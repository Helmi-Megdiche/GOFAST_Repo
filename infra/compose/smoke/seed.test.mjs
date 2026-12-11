// Tests of seed.mjs (GH-183) against a stub api: no docker, no stack. Run: node --test infra/compose/smoke/seed.test.mjs
// What they pin: every call carries the Origin of the site (the api refuses a write without it, #192), only a 200 on
// /v1/phone-checks/verify passes (the contract says 200), a second run changes nothing, the worker check, and the
// https call to Caddy's own certificate (the seed runs through the same door as the browser).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

const SITE = "https://localhost:18443";
const tmp = mkdtempSync(join(tmpdir(), "seed-test-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
const envFile = join(tmp, "smoke.env");
writeFileSync(envFile, `COMPOSE_PROFILES=setup\nSITE_URL=${SITE}\nAPP_ENV=development\n`);
// The seed reads its env file path and api base from the command line, at import time.
process.argv[2] = "http://127.0.0.1:1";
process.argv[3] = envFile;
const { seed, SMOKE_ACCOUNT } = await import("./seed.mjs");

/** A stub api. `routes` maps "METHOD /path" to [status, body]; every request is recorded. */
function handler(routes, seen) {
  return (req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const key = `${req.method} ${req.url}`;
      seen.push({ key, origin: req.headers.origin, body: raw ? JSON.parse(raw) : null });
      const [status, body] = routes[key] ?? [404, { error: { code: "NOT_FOUND" } }];
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
  };
}

async function withServer(server, run) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await run(server.address().port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const FRESH = {
  "POST /v1/sessions": [401, { error: { code: "AUTH_REQUIRED" } }],
  "POST /v1/phone-checks": [202, {}],
  "POST /v1/phone-checks/verify": [200, { phone_check_id: "check-1" }],
  "POST /v1/accounts": [201, {}],
};
const nodocker = () => [];
const code = () => "123456";

describe("seed.mjs", () => {
  it("sends the SITE_URL of the env file as Origin on every call", async () => {
    const seen = [];
    const out = await withServer(http.createServer(handler(FRESH, seen)), (port) =>
      seed({ base: `http://127.0.0.1:${port}`, services: nodocker, code }),
    );
    assert.deepEqual(out, { phone: SMOKE_ACCOUNT.phone, password: SMOKE_ACCOUNT.password, created: true });
    assert.deepEqual(
      seen.map((call) => call.key),
      ["POST /v1/sessions", "POST /v1/phone-checks", "POST /v1/phone-checks/verify", "POST /v1/accounts"],
    );
    assert.deepEqual(
      seen.map((call) => call.origin),
      [SITE, SITE, SITE, SITE],
    );
    assert.equal(seen[3].body.phone_check_id, "check-1");
  });

  it("accepts only a 200 on /v1/phone-checks/verify", async () => {
    const seen = [];
    const routes = { ...FRESH, "POST /v1/phone-checks/verify": [201, { phone_check_id: "check-1" }] };
    await withServer(http.createServer(handler(routes, seen)), async (port) => {
      await assert.rejects(
        seed({ base: `http://127.0.0.1:${port}`, services: nodocker, code }),
        /verify answered 201/,
      );
    });
    assert.ok(!seen.some((call) => call.key === "POST /v1/accounts"), "no account after a refused verify");
  });

  it("changes nothing when the account already signs in", async () => {
    const seen = [];
    const routes = { "POST /v1/sessions": [201, {}] };
    const out = await withServer(http.createServer(handler(routes, seen)), (port) =>
      seed({ base: `http://127.0.0.1:${port}`, services: nodocker, code }),
    );
    assert.equal(out.created, false);
    assert.equal(seen.length, 1);
  });

  it("stops before any call when the worker runs", async () => {
    const seen = [];
    await withServer(http.createServer(handler(FRESH, seen)), async (port) => {
      await assert.rejects(
        seed({ base: `http://127.0.0.1:${port}`, services: () => ["api", "worker"], code }),
        /the worker is running/,
      );
    });
    assert.equal(seen.length, 0);
  });

  it("says plainly that a 429 is a rate limit", async () => {
    const routes = { "POST /v1/sessions": [429, {}] };
    await withServer(http.createServer(handler(routes, [])), async (port) => {
      await assert.rejects(
        seed({ base: `http://127.0.0.1:${port}`, services: nodocker, code }),
        /rate limited/,
      );
    });
  });

  let openssl = true;
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
  } catch {
    openssl = false;
  }
  it("reaches https on Caddy's own certificate", { skip: openssl ? false : "openssl not found" }, async () => {
    const key = join(tmp, "key.pem");
    const cert = join(tmp, "cert.pem");
    execFileSync(
      "openssl",
      ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=localhost"],
      { stdio: "ignore" },
    );
    const seen = [];
    const server = https.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, handler(FRESH, seen));
    const out = await withServer(server, (port) =>
      seed({ base: `https://localhost:${port}`, services: nodocker, code }),
    );
    assert.equal(out.created, true);
    assert.equal(seen.length, 4);
  });
});
