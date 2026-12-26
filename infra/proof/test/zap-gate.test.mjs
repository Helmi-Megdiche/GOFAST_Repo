// node --test infra/proof/test/zap-gate.test.mjs : the scan gate against a local TLS server with throwaway certificates.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import { judge, startGate } from "../zap/gate.mjs";

const UUID = "5a0c0000-0000-4000-8000-000000000201";
const SECRETS = { cookie: "session=s3cr3t-session-id-value", basic: "gofast:s3cr3t-password" };
const BASIC64 = Buffer.from(SECRETS.basic).toString("base64");
const SECRET_STRINGS = ["s3cr3t-session-id-value", "s3cr3t-password", BASIC64, "s3cr3t-rotated"];
const AUTHORITY = "localhost:18443";

const op = (operationId, method, path) => ({ operationId, method, path });
const OPS = [
  op("listOrders", "GET", "/v1/orders"),
  op("getOrder", "GET", "/v1/orders/{id}"),
  op("getMe", "GET", "/v1/me"),
  op("listAddresses", "GET", "/v1/me/addresses"),
  op("createAddress", "POST", "/v1/me/addresses"),
  op("updateAddress", "PATCH", "/v1/me/addresses/{id}"),
  op("getInvoice", "GET", "/v1/invoices/{id}"),
];

let dir;
let upstream;
const seen = [];
const server = {
  me: { kind: "customer", role: null, name: "ZAP individual" },
  waf: false,
  staging: true,
};

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "zap-gate-"));
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-keyout",
      join(dir, "key.pem"),
      "-out",
      join(dir, "cert.pem"),
    ],
    { stdio: "ignore" },
  );
  upstream = https.createServer(
    { key: readFileSync(join(dir, "key.pem")), cert: readFileSync(join(dir, "cert.pem")) },
    (req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        seen.push({
          method: req.method,
          url: req.url,
          headers: req.headers,
          raw: req.rawHeaders,
          body: Buffer.concat(chunks).toString(),
          sni: req.socket.servername,
        });
        const json = (status, value, extra = {}) => {
          res.writeHead(status, { "content-type": "application/json", ...extra });
          res.end(JSON.stringify(value));
        };
        const robots =
          (server.staging && !server.silent) || server.open
            ? { "x-robots-tag": "noindex, nofollow" }
            : {};
        if (server.staging && !req.headers.authorization) return json(401, {}, robots);
        if (req.url.startsWith("/?q=")) return json(server.waf ? 403 : 200, {}, robots);
        if (server.down && !req.url.startsWith("/v1/")) return json(server.down, {}, robots);
        if (req.url === "/") return json(200, {}, robots);
        if (req.url === "/slow") return setTimeout(() => json(200, {}), 3000);
        if (req.url === "/v1/me") return req.headers.cookie ? json(200, server.me) : json(401, {});
        if (req.url === "/v1/me/addresses") return json(200, { items: [{ id: UUID }] });
        if (req.url === "/v1/orders" && req.method === "GET")
          return json(200, [{ id: "not-a-uuid" }]);
        if (req.url.startsWith("/echo")) {
          res.writeHead(200, {
            "content-type": "text/plain",
            "x-echo": req.headers.cookie,
            "set-cookie": [
              "session=s3cr3t-rotated; Path=/; HttpOnly; Secure; SameSite=Lax",
              "s3cr3t-rotated",
            ],
          });
          const body = JSON.stringify(req.headers) + SECRETS.basic;
          res.write(body.slice(0, 40)); // a secret split over two chunks is still found
          return res.end(body.slice(40));
        }
        json(200, { ok: true });
      });
    },
  );
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
});
after(() => {
  upstream.closeAllConnections();
  upstream.close();
  rmSync(dir, { recursive: true, force: true });
});

const config = (more = {}) => ({
  role: "individual",
  origin: `https://${AUTHORITY}`,
  dial: { host: "127.0.0.1", port: upstream.address().port },
  verifyTls: false,
  staging: true,
  listen: 0,
  cert: join(dir, "cert.pem"),
  key: join(dir, "key.pem"),
  ops: OPS,
  denyPages: ["/stats", "/tiles", "/ws"],
  rps: 1000,
  active: "none",
  outDir: mkdtempSync(join(dir, "out-")),
  ...more,
});
const logs = [];
const open = (more, secrets = SECRETS, extra = {}) =>
  startGate(config(more), secrets, {
    log: (l) => logs.push(l),
    now: () => 0,
    sleep: async () => {},
    ...extra,
  });

/** Raw bytes through a CONNECT tunnel: what comes back, until the gate closes. */
function tunnel(port, payload, authority = AUTHORITY) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () =>
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`),
    );
    socket.once("error", reject);
    socket.once("data", (first) => {
      if (!first.toString().startsWith("HTTP/1.1 200")) {
        let out = first.toString();
        socket.on("data", (d) => (out += d));
        socket.on("close", () => resolve(out));
        return;
      }
      const secure = tls.connect(
        { socket, rejectUnauthorized: false, servername: "localhost" },
        () => secure.write(payload),
      );
      let out = "";
      secure.on("data", (d) => (out += d));
      secure.on("end", () => resolve(out));
      secure.on("error", () => resolve(out));
      secure.on("close", () => resolve(out));
    });
  });
}
/** Stopped when the test ends, also on a failed assertion: a gate or a silent server left open would keep the run waiting. */
function closing(t, gate, hole, held = []) {
  let stopped;
  const stop = gate.stop;
  gate.stop = () => (stopped ??= stop());
  t.after(async () => {
    for (const s of held) s.destroy();
    hole?.close();
    await gate.stop();
  });
  return gate;
}
const request = (port, method, path, headers = {}, body = "") => {
  const lines = Object.entries({
    Host: AUTHORITY,
    Connection: "close",
    ...(body ? { "Content-Length": Buffer.byteLength(body) } : {}),
    ...headers,
  });
  return tunnel(
    port,
    `${method} ${path} HTTP/1.1\r\n${lines.map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n${body}`,
  );
};
const status = (answer) => Number(answer.slice(9, 12));
const plain = (port, head) =>
  new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1", () => socket.write(head));
    let out = "";
    socket.on("data", (d) => {
      out += d;
      if (out.includes("\r\n\r\n")) socket.destroy();
    });
    socket.on("close", () => resolve(out));
    socket.on("error", () => resolve(out));
  });

test("judge: every reading of a path must be allowed", () => {
  const ok = (m, p) => judge(m, p, OPS).ok;
  for (const [m, p] of [
    ["GET", "/fr"],
    ["HEAD", "/v1/orders"],
    ["GET", "/v1/orders?x=/v1/users"],
    ["GET", `/v1/orders/${UUID}`],
    ["GET", "/v1/orders/1'%20OR%201=1--"],
    ["POST", "/v1/me/addresses"],
    ["PATCH", `/v1/me/addresses/${UUID}`],
    ["POST", "/v1/me/addresses?a=%2e%2e"],
  ])
    assert.equal(ok(m, p), true, `${m} ${p}`);
  for (const p of [
    "/v1",
    "/v1/",
    "/v1/users",
    "/V1/users",
    "/v1/Orders",
    "/%76%31/users",
    "/v%31/users",
    "//v1/users",
    "/./v1/users",
    "/fr/../v1/users",
    "/fr/%2e%2e/v1/users",
    "/fr\\..\\v1\\users",
    "\\v1\\users",
    "/;a/v1/users",
    "/v1;x/users",
    "/v1/users;/v1/orders",
    "/v1/orders/",
    "/v1/orders/x/y",
    "/v1/orders/%2e%2e/users",
    "/v1/orders/..;/users",
    "/v1/orders/%2e%2e%2fusers",
    "/v1/me%2faddresses",
    "/v1/orders/%252e%252e%252fusers",
    "/fr/%252fv1",
    "/v1/orders/%255cx",
    "/stats",
    "/STATS/index.php",
    "/%73tats/x",
    "//stats",
    "/fr/../tiles/a",
    "/ws/live",
    "/v1/orders#/../users",
    "https://evil.test/v1/orders",
    "*",
    "/v1/orders é",
  ])
    assert.equal(ok("GET", p), false, `GET ${p}`);
  for (const [m, p] of [
    ["POST", "/v1/orders"],
    ["DELETE", `/v1/me/addresses/${UUID}`],
    ["POST", "/fr"],
    ["OPTIONS", "/v1/orders"],
    ["TRACE", "/fr"],
    ["PUT", "/v1/me"],
    ["POST", "/v1/me/addresses/"],
    ["POST", "//v1/me/addresses"],
    ["POST", "/v1/me/%61ddresses"],
    ["POST", "/v1/me/addresses;x"],
    ["POST", "/V1/me/addresses"],
    ["PATCH", "/v1/me/addresses/abc"],
    ["PATCH", "/v1/me/addresses/.."],
    ["PATCH", `/v1/me/addresses/%2e%2e%2forders`],
    ["PATCH", `/v1/me/addresses/${UUID}/..`],
  ])
    assert.equal(ok(m, p), false, `${m} ${p}`);
});

test("only the origin gets through, and nothing else reaches the server", async () => {
  const gate = await open();
  const before_ = seen.length;
  for (const authority of [
    "evil.test:443",
    "localhost:443",
    "localhost:18444",
    "localhost.:18443",
    "a.localhost:18443",
    "localhost.evil.test:18443",
    "127.0.0.1:18443",
    "[::1]:18443",
    "localhost",
    "user@localhost:18443",
  ])
    assert.match(
      await plain(gate.port, `CONNECT ${authority} HTTP/1.1\r\nHost: ${AUTHORITY}\r\n\r\n`),
      /^HTTP\/1.1 403[\s\S]*x-scan-gate: refused/i,
      authority,
    );
  assert.match(
    await plain(gate.port, "GET http://evil.test/x HTTP/1.1\r\nHost: evil.test\r\n\r\n"),
    /^HTTP\/1.1 403/,
  );
  assert.match(
    await plain(
      gate.port,
      `GET https://${AUTHORITY}/v1/orders HTTP/1.1\r\nHost: ${AUTHORITY}\r\n\r\n`,
    ),
    /^HTTP\/1.1 403/,
  );
  assert.match(
    await plain(
      gate.port,
      `GET / HTTP/1.1\r\nHost: ${AUTHORITY}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
    ),
    /^HTTP\/1.1 403/,
  );
  // inside the tunnel
  for (const head of [
    "GET /v1/orders HTTP/1.1\r\nHost: evil.test\r\n",
    `GET /v1/orders HTTP/1.1\r\nHost: ${AUTHORITY}\r\nHost: evil.test\r\n`,
    `GET /v1/orders HTTP/1.1\r\nHost: evil.test\r\nHost: ${AUTHORITY}\r\n`,
    "GET /v1/orders HTTP/1.1\r\nHost: localhost\r\n",
    `GET https://evil.test/v1/orders HTTP/1.1\r\nHost: ${AUTHORITY}\r\n`,
    `GET /v1/live HTTP/1.1\r\nHost: ${AUTHORITY}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`,
    `CONNECT evil.test:443 HTTP/1.1\r\nHost: ${AUTHORITY}\r\n`,
  ])
    assert.equal(status(await tunnel(gate.port, `${head}\r\n`)), 403, head);
  // framing tricks: Node refuses them before any handler
  for (const head of [
    `POST /v1/me/addresses HTTP/1.1\r\nHost: ${AUTHORITY}\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n`,
    `POST /v1/me/addresses HTTP/1.1\r\nHost: ${AUTHORITY}\r\nContent-Length: 0\r\nContent-Length: 4\r\n\r\nabcd`,
  ])
    assert.equal(status(await tunnel(gate.port, head)), 400);
  assert.equal(seen.length, before_, "nothing was forwarded");
  assert.equal(gate.stats.refusedHosts["evil.test:443"], 2);
  assert.ok(gate.stats.refusedHosts["localhost.evil.test:18443"]);
  await gate.stop();
});

test("pipelined and kept-alive requests are each judged", async () => {
  const gate = await open();
  const before_ = seen.length;
  const answer = await tunnel(
    gate.port,
    `GET /v1/orders HTTP/1.1\r\nHost: ${AUTHORITY}\r\n\r\nPOST /v1/orders HTTP/1.1\r\nHost: ${AUTHORITY}\r\nContent-Length: 0\r\n\r\nGET /v1/users HTTP/1.1\r\nHost: ${AUTHORITY}\r\nConnection: close\r\n\r\n`,
  );
  assert.deepEqual([...answer.matchAll(/HTTP\/1\.1 (\d{3})/g)].map((m) => m[1]).slice(0, 2), [
    "200",
    "403",
  ]);
  // a request hidden in the body of a GET is dropped with the body
  const hidden = `DELETE /v1/me HTTP/1.1\r\nHost: ${AUTHORITY}\r\n\r\n`;
  await request(gate.port, "GET", "/v1/orders", { "Content-Length": hidden.length }, hidden);
  assert.deepEqual(
    seen.slice(before_).map((r) => `${r.method} ${r.url} ${r.body}`),
    ["GET /v1/orders ", "GET /v1/orders "],
  );
  await gate.stop();
});

test("headers: the client's credentials and overrides are dropped, ours are added, none comes back", async () => {
  const gate = await open();
  const answer = await request(
    gate.port,
    "POST",
    "/v1/me/addresses",
    {
      Cookie: "session=mine",
      Authorization: "Bearer mine",
      "Proxy-Authorization": "Basic eA==",
      "X-Forwarded-For": "10.0.0.1",
      "X-Forwarded-Host": "evil.test",
      Forwarded: "for=1.2.3.4",
      "X-Gofast-Door": "staff",
      Origin: "https://evil.test",
      "X-HTTP-Method-Override": "DELETE",
      "X-Method-Override": "DELETE",
      "X-HTTP-Method": "DELETE",
      "X-Original-URL": "/v1/users",
      "X-Middleware-Subrequest": "a",
      X_Forwarded_For: "1",
      "X-Hop": "1",
      Connection: "close, X-Hop",
      "Accept-Encoding": "gzip",
      "Content-Type": "application/json",
    },
    '{"a":1}',
  );
  assert.equal(status(answer), 200);
  const got = seen.at(-1);
  assert.equal(got.headers.cookie, SECRETS.cookie);
  assert.equal(got.headers.authorization, `Basic ${BASIC64}`);
  assert.equal(got.headers.origin, `https://${AUTHORITY}`);
  assert.equal(got.headers.host, AUTHORITY);
  assert.equal(got.headers["accept-encoding"], "identity");
  assert.equal(got.headers["content-type"], "application/json");
  assert.equal(got.body, '{"a":1}');
  assert.equal(got.sni, "localhost");
  for (const name of [
    "proxy-authorization",
    "x-forwarded-for",
    "x-forwarded-host",
    "forwarded",
    "x-gofast-door",
    "x-http-method-override",
    "x-method-override",
    "x-http-method",
    "x-original-url",
    "x-middleware-subrequest",
    "x_forwarded_for",
    "x-hop",
    "transfer-encoding",
  ])
    assert.equal(got.headers[name], undefined, name);
  // a read carries no Origin; a chunked body is re-framed
  await request(gate.port, "GET", "/fr", { Origin: "https://evil.test" });
  assert.equal(seen.at(-1).headers.origin, undefined);
  await tunnel(
    gate.port,
    `POST /v1/me/addresses HTTP/1.1\r\nHost: ${AUTHORITY}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n2\r\nhi\r\n0\r\n\r\n`,
  );
  assert.deepEqual([seen.at(-1).body, seen.at(-1).headers["content-length"]], ["hi", "2"]);

  const echo = await request(gate.port, "GET", "/echo");
  for (const secret of SECRET_STRINGS)
    assert.equal(echo.includes(secret), false, "a secret reached the client");
  assert.match(echo, /set-cookie: session=hidden; Path=\/; HttpOnly; Secure; SameSite=Lax/i);
  assert.match(echo, /set-cookie: hidden/i);
  assert.match(echo, /x-echo: hidden/i);

  const before_ = seen.length;
  assert.equal(
    status(await request(gate.port, "POST", "/v1/me/addresses", {}, "x".repeat(1_048_577))),
    403,
  );
  assert.equal(seen.length, before_);
  await gate.stop();
});

test("statistics and files hold no secret, url or id", async () => {
  const out = config();
  const gate = await startGate(out, SECRETS, {
    log: (l) => logs.push(l),
    now: () => 0,
    sleep: async () => {},
  });
  await request(gate.port, "GET", `/v1/orders/${UUID}?q=needle`);
  await request(gate.port, "HEAD", "/fr");
  await request(gate.port, "GET", "/stats/needle");
  await request(gate.port, "POST", "/fr/needle");
  await request(gate.port, "DELETE", "/v1/orders");
  const stats = await gate.stop();
  assert.deepEqual(stats.ops, { getOrder: { "2xx": 1 } });
  const none = { limited: 0, failed: 0, failedPaths: [] };
  assert.deepEqual(stats.pages, { requests: 1, ok: 1, distinct: 1, ...none });
  assert.deepEqual(stats.refused, { host: 0, method: 2, route: 0, page: 1 });
  assert.deepEqual(stats.session, { start: true, end: true });
  assert.equal(stats.requests, 2);
  assert.equal(stats.upstreamErrors, 0); // answered requests are not counted as waiting at the stop
  const all =
    readdirSync(out.outDir)
      .map((f) => readFileSync(join(out.outDir, f), "utf8"))
      .join("") + logs.join("");
  for (const secret of [...SECRET_STRINGS, "needle"]) assert.equal(all.includes(secret), false);
  assert.equal(readFileSync(join(out.outDir, "gate-stats.json"), "utf8").includes(UUID), false);
  assert.deepEqual(JSON.parse(readFileSync(join(out.outDir, "ready.json"))), {
    ok: true,
    waf: "passing",
  });
  assert.deepEqual(JSON.parse(readFileSync(join(out.outDir, "ids.json"))), {
    "/v1/me/addresses/{id}": UUID,
  });
});

test("requests are spaced at the given rate", async () => {
  let clock = 0;
  const waits = [];
  const gate = await open({ rps: 4 }, SECRETS, {
    now: () => clock,
    sleep: async (ms) => void waits.push(ms),
  });
  waits.length = 0;
  clock = 1_000_000;
  for (let i = 0; i < 3; i++) await request(gate.port, "GET", "/fr");
  assert.deepEqual(waits, [250, 500]);
  await gate.stop();

  // an operation with a rate of its own waits for it, the others do not
  const op = OPS.find((o) => o.method === "GET" && !o.path.includes("{"));
  const slow = await open({ ops: OPS.map((o) => (o === op ? { ...o, rps: 0.5 } : o)) }, SECRETS, {
    now: () => clock,
    sleep: async (ms) => void waits.push(ms),
  });
  clock += 1_000_000;
  waits.length = 0;
  for (let i = 0; i < 3; i++) await request(slow.port, "GET", op.path);
  assert.deepEqual(
    waits.filter((ms) => ms > 100),
    [2000, 4000],
  );
  await slow.stop();
});

test("an app that goes down behind the server, a page error and a throttled page are counted", async () => {
  const gate = await open();
  for (const code of [null, 502, 500, 429, 404]) {
    server.down = code;
    await request(gate.port, "GET", "/fr/compte/Token_123?q=needle");
  }
  server.down = null;
  const { pages, unavailable, session } = await gate.stop();
  assert.equal(unavailable, 1);
  assert.deepEqual(pages, {
    requests: 5,
    ok: 1,
    distinct: 1,
    limited: 1,
    failed: 2,
    failedPaths: ["/fr/compte/:x"],
  });
  assert.equal(session.end, true, "the session probe alone does not see it");
});

test(
  "a request the server never answered is counted, also when the client left first",
  { timeout: 30_000 },
  async (t) => {
    const c = config();
    const held = [];
    let arrived;
    // takes the connection and says nothing, like a network that was cut
    const hole = net.createServer((socket) => {
      socket.on("error", () => {});
      held.push(socket);
      arrived?.(socket);
    });
    await new Promise((r) => hole.listen(0, "127.0.0.1", r));
    let failed;
    const handled = new Promise((r) => (failed = r));
    const log = (line) => line === "upstream error" && failed();
    const start = () => startGate(c, SECRETS, { log, now: () => 0, sleep: async () => {} });
    const real = c.dial.port;

    const gate = closing(t, await start(), hole, held);
    c.dial.port = hole.address().port;
    const reached = new Promise((r) => (arrived = r));
    // the gate's own end of each connection: it sees the client leave later than the client does
    const accepted = [];
    const note = ({ socket }) => accepted.push(socket);
    subscribe("net.server.socket", note);
    const client = net.connect(gate.port, "127.0.0.1", () =>
      client.write(`CONNECT ${AUTHORITY} HTTP/1.1\r\nHost: ${AUTHORITY}\r\n\r\n`),
    );
    client.once("data", () => {
      const secure = tls.connect({ socket: client, rejectUnauthorized: false }, () =>
        secure.write(`GET /fr HTTP/1.1\r\nHost: ${AUTHORITY}\r\n\r\n`),
      );
      secure.on("error", () => {});
    });
    const upstreamSocket = await reached;
    unsubscribe("net.server.socket", note);
    const own = accepted.find((s) => s.remotePort === client.localPort);
    assert.ok(own, "the gate's socket for this client");
    const left = new Promise((r) => own.once("close", r));
    client.destroy();
    await left;
    assert.equal(gate.stats.upstreamErrors, 0);
    upstreamSocket.destroy();
    await handled;
    assert.equal(gate.stats.upstreamErrors, 1);
    c.dial.port = real;
    await gate.stop();

    // and the gate itself gives up on a connection that never comes
    const impatient = closing(t, await start());
    Object.assign(c.dial, { port: hole.address().port });
    c.connectMs = 50;
    assert.equal(status(await request(impatient.port, "GET", "/fr")), 502);
    c.dial.port = real;
    delete c.connectMs;
    assert.equal((await impatient.stop()).upstreamErrors, 1);
  },
);

test("a request still waiting when the gate stops is counted as not tested, once", async (t) => {
  const c = config();
  const held = [];
  let arrived;
  const hole = net.createServer((socket) => {
    socket.on("error", () => {});
    held.push(socket);
    arrived?.();
  });
  await new Promise((r) => hole.listen(0, "127.0.0.1", r));
  let pausing;
  let failed;
  const handled = new Promise((r) => (failed = r));
  const options = {
    log: (line) => line === "upstream error" && failed(),
    now: () => 0,
    // one request is kept waiting for its turn; the others go at once
    sleep: () => {
      if (!pausing) return Promise.resolve();
      pausing();
      pausing = undefined;
      return new Promise(() => {});
    },
  };
  const gate = closing(t, await startGate(c, SECRETS, options), hole, held);
  const real = c.dial.port;
  c.dial.port = hole.address().port;
  const reached = new Promise((r) => (arrived = r));
  const sent = request(gate.port, "GET", "/fr");
  await reached;
  const paced = new Promise((r) => (pausing = r));
  const queued = request(gate.port, "GET", "/en");
  await paced;
  c.dial.port = real; // the gate's own last probe reaches the server, and is not counted

  const stats = await gate.stop();
  const written = JSON.parse(readFileSync(join(c.outDir, "gate-stats.json"), "utf8"));
  assert.equal(written.session.end, true);
  assert.deepEqual([written.requests, written.upstreamErrors], [2, 2]);
  await Promise.all([sent, queued]);
  for (const s of held) s.destroy(); // the request that was sent now fails: already counted
  await handled;
  assert.equal(stats.upstreamErrors, 2);
});

test("the limit on connecting ends once connected: a slower answer still passes", async (t) => {
  const c = config();
  // long enough that connecting here never takes it, shorter than the answer
  c.connectMs = 2000;
  const gate = closing(t, await startGate(c, SECRETS, { now: () => 0, sleep: async () => {} }));
  assert.equal(status(await request(gate.port, "GET", "/slow")), 200);
});

test("probes refuse what is not the staging server and the ZAP account", async () => {
  const refused = async (more, reason, secrets = SECRETS) => {
    const c = config(more);
    await assert.rejects(startGate(c, secrets, { now: () => 0, sleep: async () => {} }));
    const ready = JSON.parse(readFileSync(join(c.outDir, "ready.json")));
    assert.equal(ready.ok, false);
    assert.match(ready.reason, reason);
    assert.equal(/localhost|127\.0|s3cr3t/.test(ready.reason), false);
  };
  const reset = () =>
    Object.assign(server, {
      me: { kind: "customer", role: null, name: "ZAP individual" },
      waf: false,
      staging: true,
    });
  server.staging = false;
  await refused({}, /staging/);
  // noindex and the 401 are both asked for on a basic origin
  Object.assign(server, { open: true });
  await refused({}, /staging/);
  Object.assign(server, { open: false, staging: true, silent: true });
  await refused({}, /staging/);
  server.silent = false;
  reset();
  server.me.name = "Amine Ben Test";
  await refused({}, /ZAP account/);
  server.me = { kind: "staff", role: "admin", name: "ZAP agent" };
  await refused({ role: "agent" }, /ZAP account/);
  await refused({ role: "individual" }, /ZAP account/);
  await refused({ role: "visitor" }, /ZAP account/); // the visitor must be signed out
  reset();
  server.waf = true;
  await refused({ active: "quick" }, /DetectionOnly/);
  const gate = await open();
  assert.equal(gate.stats.waf, "blocking");
  server.me.name = "someone else";
  assert.equal((await gate.stop()).session.end, false);
  reset();
  await refused({}, /bearer key/, { bearer: "fg_test_x", basic: SECRETS.basic });
  await refused({ dial: { host: "127.0.0.1", port: 1 } }, /cannot be reached/);
});

test("the command line: secrets on stdin only, exit 2 on refusal, statistics on SIGTERM", async () => {
  const run = (c, input) => {
    writeFileSync(join(dir, "gate.json"), JSON.stringify(c));
    const child = spawn(process.execPath, [
      fileURLToPath(new URL("../zap/gate.mjs", import.meta.url)),
      join(dir, "gate.json"),
    ]);
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    child.stdin.end(input);
    return { child, output: () => output, done: new Promise((r) => child.on("exit", r)) };
  };
  const bad = run(config(), `{"cookie": "session=s3cr3t-session-id-value"`);
  assert.equal(await bad.done, 2);
  assert.equal(bad.output().includes("s3cr3t"), false);

  const c = config();
  const good = run(c, JSON.stringify(SECRETS));
  const ready = () => readdirSync(c.outDir).includes("ready.json");
  while (!ready() && good.child.exitCode === null) await new Promise((r) => setImmediate(r));
  good.child.kill("SIGTERM");
  assert.equal(await good.done, 0);
  assert.equal(JSON.parse(readFileSync(join(c.outDir, "gate-stats.json"))).session.end, true);
  assert.equal(good.output().includes("s3cr3t"), false);
});

test("a proxied plain-HTTP request is refused", async () => {
  const gate = await open();
  const code = await new Promise((r) =>
    http.get({ host: "127.0.0.1", port: gate.port, path: `http://${AUTHORITY}/v1/orders` }, (res) =>
      r(res.resume().statusCode),
    ),
  );
  assert.equal(code, 403);
  await gate.stop();
});
