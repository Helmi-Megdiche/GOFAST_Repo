// The scan gate (ZC4, #235): ZAP's only way out. It lets one origin through, allows listed API routes only, and adds the
// credentials itself, so ZAP never holds one. Node builtins only: it runs alone in a plain node image.
// Usage: node gate.mjs <gate.json>, the secrets as one JSON object on stdin. Never logs or writes a secret.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";

export const DENY_PAGES = ["/stats", "/tiles", "/ws"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BODY = 1_048_576;
const MAX_SCRUB = 2 * 1_048_576;
const WAF_ATTACK = "/?q=%3Cscript%3Ealert(1)%3C%2Fscript%3E";
const REFUSAL =
  "HTTP/1.1 403 Forbidden\r\nx-scan-gate: refused\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
// never taken from ZAP: credentials, proxy and forwarding headers, method and URL overrides, and the framing (rebuilt here)
const DROP =
  /^(cookie|authorization|proxy-.*|x-forwarded-.*|forwarded|x-real-ip|x-gofast-.*|origin|host|x-http-method.*|x-method-override|x-original-url|x-rewrite-url|x-middleware-.*|connection|keep-alive|te|trailer|transfer-encoding|upgrade|content-length|expect|accept-encoding|.*_.*)$/; // MUT-drop

const decodeOnce = (s) =>
  s.replace(/%([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));

/** The segments a normalising server would see: backslashes, ;params, empty, "." and ".." segments resolved. */
function normalise(decoded) {
  const out = [];
  for (const part of decoded.replaceAll("\\", "/").split("/")) {
    const s = part.split(";")[0];
    if (s === "..") out.pop();
    else if (s !== "" && s !== ".") out.push(s);
  }
  return out;
}

/** A page address with nothing private in it: a token or an id becomes `:x`. */
export const pageRoute = (path) =>
  path
    .split("/")
    .map((s) => (s === "" || /^[a-z-]{1,40}$/.test(s) ? s : ":x"))
    .join("/");

/** The op whose template fits these segments, the one with the most literal segments first. */
function matchOp(segs, ops, method, param = () => true) {
  let best = null;
  let score = -1;
  for (const op of ops) {
    if (method && op.method.toUpperCase() !== method) continue;
    const t = op.path.slice(1).split("/");
    if (t.length !== segs.length) continue;
    let literals = 0;
    const fits = t.every((p, i) => {
      if (p.startsWith("{")) return segs[i] !== "" && param(segs[i]);
      literals++;
      return p === segs[i];
    });
    if (fits && literals > score) [best, score] = [op, literals];
  }
  return best;
}

/**
 * May this origin-form request go through? `{ ok: true, op }` (op null for a page) or `{ ok: false, reason }`.
 * A read passes only when every reading of its path (as sent, and normalised) is allowed. A write passes only as sent,
 * in plain characters, on a listed route with UUID ids, so no server can read another route in it.
 */
export function judge(method, target, ops, denyPages = DENY_PAGES) {
  const no = (reason) => ({ ok: false, reason });
  if (!target.startsWith("/") || target.includes("#")) return no("host");
  const path = target.split("?")[0];
  if (/[^\x21-\x7e]/.test(path)) return no("route");
  const decoded = decodeOnce(path);
  if (/%(2f|5c|2e)/i.test(decoded)) return no("route"); // MUT-double
  const raw = path.slice(1).split("/");
  const norm = normalise(decoded);
  const m = method === "HEAD" ? "GET" : method;
  if (m !== "GET") {
    const v1 = norm[0]?.toLowerCase() === "v1";
    if (!/^\/v1(\/[A-Za-z0-9_-]+)+$/.test(path)) return no(v1 ? "route" : "method"); // MUT-canonical
    const op = matchOp(raw, ops, m, (s) => UUID.test(s)); // MUT-write
    return op ? { ok: true, op } : no(matchOp(raw, ops) ? "method" : "route");
  }
  let found = null;
  for (const segs of [raw, norm]) {
    // MUT-readings
    const head = (segs[0] ?? "").toLowerCase();
    if (head === "v1") {
      const op = matchOp(segs, ops, "GET");
      if (!op) return no(matchOp(segs, ops) ? "method" : "route"); // MUT-route
      found = op;
    } else if (denyPages.includes(`/${head}`)) return no("page"); // MUT-page
  }
  return { ok: true, op: found };
}

function secretStrings({ cookie, bearer, basic }) {
  const all = [
    cookie,
    cookie?.slice(cookie.indexOf("=") + 1),
    bearer,
    basic,
    basic?.slice(basic.indexOf(":") + 1),
  ];
  if (basic) all.push(Buffer.from(basic).toString("base64"));
  // as latin1 of their UTF-8 bytes, so that replacing works on any response without re-encoding it
  return [
    ...new Set(all.filter((s) => s && s.length >= 3).map((s) => Buffer.from(s).toString("latin1"))),
  ].sort((a, b) => b.length - a.length);
}

function responseHeaders(raw, scrub) {
  const out = [];
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i].toLowerCase();
    if (/^(connection|keep-alive|transfer-encoding|trailer|upgrade|proxy-.*)$/.test(name)) continue;
    let value = raw[i + 1];
    if (name === "set-cookie")
      value = value.replace(/^([^=;]*=)?[^;]*/, (_, n) => `${n ?? ""}hidden`); // MUT-setcookie
    out.push(raw[i], scrub(value));
  }
  return out;
}

const readAll = (stream, cap) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    stream.on("data", (c) => {
      size += c.length;
      if (size > cap) resolve(null);
      else chunks.push(c);
    });
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    stream.on("error", reject);
  });

function writeJson(dir, name, value) {
  writeFileSync(join(dir, `${name}.tmp`), JSON.stringify(value, null, 1));
  renameSync(join(dir, `${name}.tmp`), join(dir, name));
}

export async function startGate(
  config,
  secrets,
  { log = () => {}, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {},
) {
  const origin = new URL(config.origin);
  const hostname = origin.hostname.toLowerCase();
  const port = Number(origin.port || 443);
  const authority = `${hostname}:${port}`;
  const hostHeader = port === 443 ? hostname : authority;
  const denyPages = config.denyPages ?? DENY_PAGES;
  const secretList = secretStrings(secrets);
  const scrub = (s) => secretList.reduce((t, secret) => t.replaceAll(secret, "hidden"), s); // MUT-scrub
  const stats = {
    role: config.role,
    waf: null,
    requests: 0,
    refused: { host: 0, method: 0, route: 0, page: 0 },
    refusedHosts: {},
    ops: {},
    pages: { requests: 0, ok: 0, distinct: 0, limited: 0, failed: 0, failedPaths: [] },
    upstreamErrors: 0,
    unavailable: 0,
    session: { start: false, end: false },
  };
  const pagePaths = new Set();
  const waiting = new Set(); // one entry per counted request the server has not answered yet

  const slots = new Map(); // "" for all requests, and one per op with a rate of its own
  async function pace(key = "", rps = config.rps) {
    const t = now();
    const at = Math.max(t, slots.get(key) ?? 0);
    slots.set(key, at + 1000 / rps);
    if (at > t) await sleep(at - t); // MUT-rate
  }

  /** The only way to the server: pinned address, origin's name for TLS and Host, our credentials. */
  async function send(method, path, extra, body, auth = true) {
    await pace();
    const headers = [
      "Host",
      hostHeader,
      "Accept-Encoding",
      "identity",
      "Connection",
      "close",
      ...extra,
    ];
    if (auth) {
      if (secrets.cookie) headers.push("Cookie", secrets.cookie);
      if (secrets.bearer) headers.push("Authorization", `Bearer ${secrets.bearer}`);
      else if (secrets.basic)
        headers.push("Authorization", `Basic ${Buffer.from(secrets.basic).toString("base64")}`);
    }
    if (method !== "GET" && method !== "HEAD")
      headers.push("Origin", config.origin, "Content-Length", String(body?.length ?? 0));
    return new Promise((resolve, reject) => {
      const req = https.request(
        {
          host: config.dial.host,
          port: config.dial.port,
          servername: hostname,
          rejectUnauthorized: config.verifyTls,
          agent: false,
          method,
          path,
          headers,
        },
        resolve,
      );
      req.setTimeout(60_000, () => req.destroy(new Error("timeout")));
      // the timeout above starts once connected: a cut network would leave the connection hanging for two minutes
      const connecting = setTimeout(
        () => req.destroy(new Error("no connection")),
        config.connectMs ?? 30_000,
      );
      req.on("socket", (s) => s.once("secureConnect", () => clearTimeout(connecting)));
      req.on("close", () => clearTimeout(connecting));
      req.on("error", reject);
      req.end(body);
    });
  }

  // ---- probes: nothing is listening until they pass ----

  async function probe(path, auth = true) {
    const res = await send("GET", path, [], undefined, auth);
    const body = await readAll(res, MAX_SCRUB);
    let json = null;
    try {
      json = JSON.parse(body.toString("utf8"));
    } catch {
      // not JSON: the status is what counts
    }
    return { status: res.statusCode, headers: res.headers, json };
  }

  async function sessionGood() {
    if (config.role === "partner") return (await probe("/v1/partner/orders")).status === 200;
    const { status, json } = await probe("/v1/me");
    if (config.role === "visitor") return status === 401;
    if (status !== 200 || !json?.name?.startsWith("ZAP ")) return false; // MUT-name
    // a customer has no role and a merchant's is the role inside the company: `kind` says which they are
    if (config.role === "individual") return json.kind === "customer";
    if (config.role === "merchant") return json.kind === "merchant";
    return json.kind === "staff" && json.role === config.role; // MUT-role
  }

  async function harvest() {
    const ids = {};
    const lists = new Map();
    for (const op of config.ops) {
      const [prefix, rest] = op.path.split("/{");
      if (
        rest === undefined ||
        !config.ops.some((o) => o.method.toUpperCase() === "GET" && o.path === prefix)
      )
        continue;
      if (!lists.has(prefix)) lists.set(prefix, (await probe(prefix)).json);
      const body = lists.get(prefix);
      const item = (
        Array.isArray(body) ? body : Object.values(body ?? {}).find(Array.isArray)
      )?.[0];
      const name = rest.split("}")[0];
      const value =
        name === "id" ? (UUID.test(item?.id) ? item.id : null) : (item?.[name] ?? item?.id);
      if (typeof value === "string" && /^[\w-]{1,64}$/.test(value)) ids[op.path] = value;
    }
    return ids;
  }

  const fail = (reason) => {
    writeJson(config.outDir, "ready.json", { ok: false, reason });
    throw Object.assign(new Error(reason), { probe: true });
  };
  if (secrets.bearer && secrets.basic)
    fail("a bearer key and a basic password cannot both be sent");
  let waf;
  try {
    if (config.staging) {
      const root = await probe("/", false);
      const noindex = String(root.headers["x-robots-tag"] ?? "").includes("noindex");
      if (!noindex || (secrets.basic && root.status !== 401))
        fail("the server does not say it is staging"); // MUT-staging
    }
    if (!(await sessionGood())) fail("the session is not the expected ZAP account"); // MUT-session
    stats.session.start = true;
    waf = (await probe(WAF_ATTACK)).status === 403 ? "blocking" : "passing";
    stats.waf = waf;
    if (config.active !== "none" && waf === "blocking")
      fail("set WAF_ENGINE=DetectionOnly for an active scan"); // MUT-waf
    writeJson(config.outDir, "ids.json", await harvest());
  } catch (e) {
    if (e.probe) throw e;
    fail("the server cannot be reached");
  }

  // ---- the proxy ----

  const count = (reason, name) => {
    stats.refused[reason]++;
    if (name !== undefined) {
      const key = name.replace(/[^\w.:[\]-]/g, "?").slice(0, 100);
      if (Object.hasOwn(stats.refusedHosts, key) || Object.keys(stats.refusedHosts).length < 50)
        stats.refusedHosts[key] =
          (Object.hasOwn(stats.refusedHosts, key) ? stats.refusedHosts[key] : 0) + 1;
    }
    log(`refused: ${reason}`);
  };
  const refuse = (res, reason, name) => {
    count(reason, name);
    res.writeHead(403, { "x-scan-gate": "refused", "content-length": "0", connection: "close" });
    res.end();
  };
  const refuseSocket = (socket, name) => {
    count("host", name);
    socket.on("error", () => {});
    socket.end(REFUSAL);
  };
  /** The name a stray request asked for, never its path. */
  const named = (req) => {
    try {
      return new URL(req.url).host;
    } catch {
      return String(req.headers.host ?? "none");
    }
  };

  async function handle(req, res) {
    const hosts = req.rawHeaders.filter((h, i) => i % 2 === 0 && h.toLowerCase() === "host").length;
    const host = String(req.headers.host ?? "").toLowerCase();
    if (hosts !== 1 || (host !== authority && host !== hostHeader))
      return refuse(res, "host", host || "none"); // MUT-host
    if (!req.url.startsWith("/")) return refuse(res, "host", named(req));
    const verdict = judge(req.method, req.url, config.ops, denyPages);
    if (!verdict.ok) return refuse(res, verdict.reason);
    const read = req.method === "GET" || req.method === "HEAD";
    let body;
    if (read) req.resume();
    else {
      body =
        Number(req.headers["content-length"] ?? 0) > MAX_BODY ? null : await readAll(req, MAX_BODY);
      if (body === null) return refuse(res, "route"); // MUT-cap
    }
    const listed = String(req.headers.connection ?? "")
      .toLowerCase()
      .split(",")
      .map((s) => s.trim());
    const extra = [];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i].toLowerCase();
      if (!DROP.test(name) && !listed.includes(name))
        extra.push(req.rawHeaders[i], req.rawHeaders[i + 1]);
    }

    stats.requests++;
    const { op } = verdict;
    const opStats = op ? (stats.ops[op.operationId] ??= {}) : null;
    if (!op) {
      stats.pages.requests++;
      pagePaths.add(req.url.split("?")[0]);
      stats.pages.distinct = pagePaths.size;
    }
    const ticket = {};
    waiting.add(ticket);
    if (op?.rps) await pace(op.operationId, op.rps);
    const upstream = await send(req.method, req.url, extra, body).catch((e) => {
      // even when ZAP has given up waiting: this request was not tested (unless stop() has counted it)
      if (waiting.delete(ticket)) stats.upstreamErrors++;
      e.counted = true;
      throw e;
    });
    waiting.delete(ticket);
    const status = upstream.statusCode;
    // Caddy answers these when the app behind it is down. An api route may answer 503 itself.
    if (status === 502 || status === 504 || (status === 503 && !op)) stats.unavailable++;
    if (opStats) {
      const keys = [
        `${Math.floor(status / 100)}xx`,
        ...([401, 403, 429].includes(status) ? [String(status)] : []),
      ];
      for (const k of keys) opStats[k] = (opStats[k] ?? 0) + 1;
    } else if ((status >= 200 && status < 300) || status === 304) stats.pages.ok++;
    else if (status === 429) stats.pages.limited++;
    else if (status >= 500) {
      stats.pages.failed++;
      const page = pageRoute(req.url.split("?")[0]);
      const known = stats.pages.failedPaths;
      if (known.length < 20 && !known.includes(page)) known.push(page);
    }

    const headers = responseHeaders(upstream.rawHeaders, scrub);
    const type = upstream.headers["content-type"];
    const textual = !type || /text|json|xml|javascript|html|csv|urlencoded|yaml/i.test(type);
    if (!textual || req.method === "HEAD") {
      res.writeHead(status, headers);
      return pipeline(upstream, res);
    }
    // a compressed text cannot be searched for secrets, and we asked for none
    if (!["", "identity"].includes(upstream.headers["content-encoding"] ?? "")) {
      upstream.destroy();
      throw new Error("encoded answer");
    }
    const unsized = headers.filter(
      (_, i) => headers[i - (i % 2)].toLowerCase() !== "content-length",
    );
    const chunks = [];
    let size = 0;
    const clean = () => Buffer.from(scrub(Buffer.concat(chunks).toString("latin1")), "latin1");
    for await (const chunk of upstream) {
      if (res.headersSent) {
        res.write(chunk);
        continue;
      }
      chunks.push(chunk);
      size += chunk.length;
      if (size > MAX_SCRUB) {
        res.writeHead(status, unsized);
        res.write(clean());
      }
    }
    if (res.headersSent) return res.end();
    const out = clean();
    res.writeHead(
      status,
      status === 204 || status === 304
        ? unsized
        : [...unsized, "Content-Length", String(out.length)],
    );
    res.end(out);
  }

  const sockets = new Set();
  const inner = https.createServer(
    { cert: readFileSync(config.cert), key: readFileSync(config.key) },
    (req, res) => {
      handle(req, res).catch((e) => {
        // an answer cut by ZAP hanging up is not the server's fault
        if (!e.counted && !req.socket.destroyed) stats.upstreamErrors++;
        log("upstream error");
        if (res.headersSent) return res.destroy();
        res.writeHead(502, { "content-length": "0", connection: "close" });
        res.end();
      });
    },
  );
  inner.on("upgrade", (req, socket) => refuseSocket(socket, String(req.headers.host ?? "none")));
  inner.on("connect", (req, socket) => refuseSocket(socket, req.url));
  inner.on("tlsClientError", (_, socket) => socket.destroy());

  const outer = http.createServer((req, res) => refuse(res, "host", named(req))); // MUT-plain
  outer.on("upgrade", (req, socket) => refuseSocket(socket, named(req)));
  outer.on("connect", (req, socket, head) => {
    // early bytes are refused: a client waits for the 200 before it starts TLS
    if (req.url.toLowerCase() !== authority || head.length) return refuseSocket(socket, req.url); // MUT-connect
    socket.on("error", () => {});
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    inner.emit("connection", socket);
  });
  outer.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) =>
    outer.once("error", reject).listen(config.listen, "0.0.0.0", resolve),
  );
  writeJson(config.outDir, "ready.json", { ok: true, waf });

  async function stop() {
    try {
      stats.session.end = await sessionGood();
    } catch {
      stats.session.end = false;
    }
    // still waiting for its turn or for the server: not tested either
    stats.upstreamErrors += waiting.size;
    waiting.clear();
    writeJson(config.outDir, "gate-stats.json", stats);
    for (const s of sockets) s.destroy();
    await new Promise((resolve) => outer.close(resolve));
    return stats;
  }
  return { port: outer.address().port, stats, stop };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // handled from the start: ready.json is written before the caller gets the gate, and a signal may follow at once
  let ready;
  let stopping;
  const gate = new Promise((resolve) => (ready = resolve));
  for (const signal of ["SIGTERM", "SIGINT"])
    process.on(signal, () => (stopping ??= gate.then((g) => g.stop()).then(() => process.exit(0))));
  try {
    const config = JSON.parse(readFileSync(process.argv[2], "utf8"));
    const secrets = JSON.parse(readFileSync(0, "utf8"));
    ready(await startGate(config, secrets, { log: (line) => console.error(`gate: ${line}`) }));
  } catch (e) {
    // never the error's own text: a parse error would quote the secrets
    console.error(`gate: not started: ${e.probe ? e.message : "bad configuration"}`);
    process.exit(2);
  }
}
