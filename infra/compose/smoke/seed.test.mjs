// Tests of seed.mjs (GH-183) against a stub api: no docker, no stack. Run: node --test infra/compose/smoke/seed.test.mjs
// What they pin: every call carries the Origin of the site (the api refuses a write without it, #192), only a 200 on
// /v1/phone-checks/verify passes (the contract says 200), a second run changes nothing, the worker check, and the
// https call to Caddy's own certificate (the seed runs through the same door as the browser).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, describe, it } from "node:test";

const SITE = "https://localhost:18443";
const tmp = mkdtempSync(join(tmpdir(), "seed-test-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
const envFile = join(tmp, "smoke.env");
writeFileSync(envFile, `COMPOSE_PROFILES=setup\nSITE_URL=${SITE}\nAPP_ENV=development\n`);
// The seed reads its env file path and api base from the command line, at import time.
process.argv[2] = "http://127.0.0.1:1";
process.argv[3] = envFile;
const { seed, SMOKE_ACCOUNT, SMOKE_MERCHANT } = await import("./seed.mjs");

/** A stub api. `routes` maps "METHOD /path" to [status, body], or to a function of the request body; every request is recorded. */
function handler(routes, seen) {
  return (req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const key = `${req.method} ${req.url}`;
      const sent = raw ? JSON.parse(raw) : null;
      seen.push({ key, origin: req.headers.origin, body: sent });
      const route = routes[key] ?? [404, { error: { code: "NOT_FOUND" } }];
      const [status, body] = typeof route === "function" ? route(sent) : route;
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
    assert.deepEqual(out, {
      phone: SMOKE_ACCOUNT.phone,
      password: SMOKE_ACCOUNT.password,
      created: true,
      merchant: { phone: SMOKE_MERCHANT.phone, password: SMOKE_MERCHANT.password, created: true },
    });
    const oneAccount = ["POST /v1/sessions", "POST /v1/phone-checks", "POST /v1/phone-checks/verify", "POST /v1/accounts"];
    assert.deepEqual(
      seen.map((call) => call.key),
      [...oneAccount, ...oneAccount],
    );
    assert.deepEqual(
      seen.map((call) => call.origin),
      Array(8).fill(SITE),
    );
    assert.equal(seen[3].body.phone_check_id, "check-1");
    assert.deepEqual(
      [seen[3], seen[7]].map((call) => [call.body.kind, call.body.phone, call.body.name]),
      [
        ["customer", SMOKE_ACCOUNT.phone, SMOKE_ACCOUNT.name],
        ["merchant", SMOKE_MERCHANT.phone, SMOKE_MERCHANT.name],
      ],
    );
  });

  it("creates only the merchant when the customer already signs in", async () => {
    const seen = [];
    const routes = {
      ...FRESH,
      "POST /v1/sessions": (body) => (body.identifier === SMOKE_ACCOUNT.phone ? [201, {}] : [401, {}]),
    };
    const out = await withServer(http.createServer(handler(routes, seen)), (port) =>
      seed({ base: `http://127.0.0.1:${port}`, services: nodocker, code }),
    );
    assert.equal(out.created, false);
    assert.equal(out.merchant.created, true);
    assert.deepEqual(
      seen.filter((call) => call.key === "POST /v1/accounts").map((call) => call.body.kind),
      ["merchant"],
    );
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

  it("changes nothing when both accounts already sign in", async () => {
    const seen = [];
    const routes = { "POST /v1/sessions": [201, {}] };
    const out = await withServer(http.createServer(handler(routes, seen)), (port) =>
      seed({ base: `http://127.0.0.1:${port}`, services: nodocker, code }),
    );
    assert.equal(out.created, false);
    assert.equal(out.merchant.created, false);
    assert.equal(seen.length, 2);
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
    assert.equal(seen.length, 8);
  });
});

// ---- GH-224: the fake staff -----------------------------------------------------------------------------------------------------
import { totpCode } from "./totp.mjs";
const { seedStaff, SMOKE_STAFF } = await import("./seed.mjs");

/** A stub of `psql`: a tiny in-memory database of the staff tables, and a log of every statement with its login. */
function stubDb() {
  const accounts = new Map(); // id -> { enrolled }
  const log = [];
  const sql = (user, statement) => {
    log.push({ user, statement });
    if (statement.startsWith("select a.id")) {
      return [...accounts].map(([id, a]) => `${id} ${a.enrolled}\n`).join("");
    }
    if (statement.startsWith("insert into core.accounts")) {
      const id = /values \('([0-9a-f-]{36})'/.exec(statement)[1];
      if (!accounts.has(id)) accounts.set(id, { enrolled: false });
      return "";
    }
    const enrol = /staff_totp_enrol\('([0-9a-f-]{36})'::uuid, decode\('([0-9a-f]+)', 'hex'\), (null::uuid|'[0-9a-f-]{36}'::uuid)\)/.exec(statement);
    if (enrol) {
      const row = accounts.get(enrol[1]);
      assert.ok(row, "enrols an account that exists");
      assert.equal(row.enrolled, false, "never enrols twice");
      row.enrolled = true;
      return "";
    }
    throw new Error(`unexpected statement ${statement}`);
  };
  return { sql, log, accounts };
}
const fakeHash = async () => "$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA";
const fakeEncrypt = (secret, id) => Buffer.concat([Buffer.from(id), Buffer.from(secret.map((b) => b ^ 0x5a))]);
const staffOptions = (db, over = {}) => ({
  base: "https://localhost:18443",
  sql: db.sql,
  hash: fakeHash,
  encrypt: fakeEncrypt,
  appEnv: () => "development",
  ...over,
});

/** The seeded account of a role as the database names it. */
const staffOf = (role) => Object.values(SMOKE_STAFF).find((who) => who.role === role);

describe("seedStaff (GH-224)", () => {
  const ROLES = ["admin", "agent", "logistics", "cashier", "accountant", "operations", "customer_service"];

  it("creates the admin first with no --by, then the others by the admin, with the migrator", async () => {
    const db = stubDb();
    const out = await seedStaff(staffOptions(db));
    assert.equal(out.admin.created, true);
    assert.equal(out.agent.created, true);
    assert.equal(out.admin.email, "admin.smoke@fastgo.example");
    assert.deepEqual(Object.keys(out), ROLES);
    const enrols = db.log.filter((c) => c.statement.includes("staff_totp_enrol"));
    assert.deepEqual(enrols.map((c) => c.user), ROLES.map(() => "fastgo_migrator"));
    assert.match(enrols[0].statement, new RegExp(`'${SMOKE_STAFF.admin.id}'::uuid, decode\\('[0-9a-f]+', 'hex'\\), null::uuid`));
    for (const [index, role] of ROLES.slice(1).entries()) {
      assert.match(enrols[index + 1].statement, new RegExp(`'${staffOf(role).id}'::uuid, decode\\('[0-9a-f]+', 'hex'\\), '${SMOKE_STAFF.admin.id}'::uuid`));
    }
    const inserts = db.log.filter((c) => c.statement.startsWith("insert into core.accounts"));
    assert.deepEqual(inserts.map((c) => c.user), ROLES.map(() => "postgres"));
    assert.deepEqual(inserts.map((c, i) => c.statement.includes(`'${ROLES[i]}'`)), ROLES.map(() => true));
    assert.ok(inserts.every((c) => c.statement.includes("'staff'") && c.statement.includes("@fastgo.example")));
  });

  it("changes nothing the second time: only the read runs", async () => {
    const db = stubDb();
    await seedStaff(staffOptions(db));
    const before = db.log.length;
    const again = await seedStaff(staffOptions(db));
    assert.equal(again.admin.created, false);
    assert.deepEqual(Object.values(again).map((who) => who.created), ROLES.map(() => false));
    assert.equal(db.log.length - before, 1, "one read, no write");
  });

  it("finishes a half-done run: an account that exists but is not enrolled is enrolled, not inserted again", async () => {
    const db = stubDb();
    db.accounts.set(SMOKE_STAFF.admin.id, { enrolled: true });
    db.accounts.set(SMOKE_STAFF.agent.id, { enrolled: false });
    for (const role of ROLES.slice(2)) db.accounts.set(staffOf(role).id, { enrolled: true });
    const out = await seedStaff(staffOptions(db));
    assert.equal(out.admin.created, false);
    assert.equal(out.agent.created, true);
    assert.equal(db.log.filter((c) => c.statement.startsWith("insert")).length, 0);
    assert.equal(db.log.filter((c) => c.statement.includes("staff_totp_enrol")).length, 1);
  });

  it("gives a stack seeded with the admin and the agent only the accounts it lacks", async () => {
    const db = stubDb();
    db.accounts.set(SMOKE_STAFF.admin.id, { enrolled: true });
    db.accounts.set(SMOKE_STAFF.agent.id, { enrolled: true });
    const out = await seedStaff(staffOptions(db));
    assert.deepEqual(Object.values(out).map((who) => who.created), [false, false, true, true, true, true, true]);
    assert.equal(db.log.filter((c) => c.statement.startsWith("insert")).length, 5);
  });

  it("never prints or sends the secret in clear, and keeps the password hash out of the result", async () => {
    const db = stubDb();
    const out = await seedStaff(staffOptions(db));
    const everything = JSON.stringify(out) + db.log.map((c) => c.statement).join("\n");
    assert.ok(!everything.includes(SMOKE_STAFF.totpSecret.toString("ascii")));
    assert.ok(!everything.includes(SMOKE_STAFF.totpSecret.toString("hex")));
    assert.ok(!JSON.stringify(out).includes("argon2"));
  });

  it("refuses a production env, a production api and an address that is not local, before any statement", async () => {
    const db = stubDb();
    await assert.rejects(seedStaff(staffOptions(db, { appEnv: () => "production" })), /APP_ENV=production/);
    await assert.rejects(seedStaff(staffOptions(db, { base: "https://staging.gofast.test" })), /not a local address/);
    assert.equal(db.log.length, 0);
  });

  // the api container holds NODE_ENV only (compose passes APP_ENV under that name): a stub docker that knows no other name
  it("refuses when the running api is production, asked for its NODE_ENV", { skip: process.platform === "win32" }, async () => {
    const stub = join(tmp, "docker");
    writeFileSync(stub, '#!/bin/sh\ncase "$*" in *"printenv NODE_ENV") echo production ;; *) exit 1 ;; esac\n');
    chmodSync(stub, 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${tmp}${delimiter}${path}`;
    try {
      const db = stubDb();
      await assert.rejects(seedStaff(staffOptions(db, { appEnv: undefined })), /APP_ENV=production/);
      assert.equal(db.log.length, 0);
    } finally {
      process.env.PATH = path;
    }
  });

  const STAGING = { SITE_URL: "https://staging.gofast.test", APP_ENV: "development" };
  const SMOKE = { SITE_URL: SITE, COMPOSE_PROFILES: "setup", APP_ENV: "development" };
  const envOf = (values) => (key) => values[key];

  it("refuses an env file whose SITE_URL is not a localhost origin (staging host, 127.0.0.1 api)", async () => {
    const db = stubDb();
    const env = envOf({ ...SMOKE, SITE_URL: STAGING.SITE_URL });
    await assert.rejects(seedStaff(staffOptions(db, { base: "http://127.0.0.1:14000", env })), /SITE_URL .* not a localhost origin/);
    await assert.rejects(seed({ base: "http://127.0.0.1:1", services: nodocker, code, env }), /SITE_URL .* not a localhost origin/);
    assert.equal(db.log.length, 0);
  });

  it("refuses an env file without the setup compose profile (the staging example has none)", async () => {
    const db = stubDb();
    for (const profiles of [undefined, "", "monitoring"]) {
      const env = envOf({ ...SMOKE, COMPOSE_PROFILES: profiles });
      await assert.rejects(seedStaff(staffOptions(db, { env })), /COMPOSE_PROFILES .* setup/);
      await assert.rejects(seed({ base: "http://127.0.0.1:1", services: nodocker, code, env }), /COMPOSE_PROFILES .* setup/);
    }
    await seedStaff(staffOptions(db, { env: envOf({ ...SMOKE, COMPOSE_PROFILES: "monitoring, setup" }) }));
  });

  it("refuses APP_ENV=production read from the env file itself, in both seeds", async () => {
    const original = readFileSync(envFile, "utf8");
    writeFileSync(envFile, original.replace("APP_ENV=development", "APP_ENV=production"));
    try {
      const db = stubDb();
      await assert.rejects(seedStaff(staffOptions(db)), /APP_ENV=production/);
      await assert.rejects(seed({ base: "http://127.0.0.1:1", services: nodocker, code }), /APP_ENV=production/);
      assert.equal(db.log.length, 0);
    } finally {
      writeFileSync(envFile, original);
    }
  });

  it("refuses a hash that is not an argon2id string", async () => {
    const db = stubDb();
    await assert.rejects(seedStaff(staffOptions(db, { hash: async () => "x'; drop table core.accounts; --" })), /hash shape/);
    assert.equal(db.log.filter((c) => c.statement.startsWith("insert")).length, 0);
  });
});

// The api's own modules, when this machine can load them (Node with type stripping, apps/api installed); else those tests skip.
const apiLoads = await import("../../../apps/api/src/auth/totp.ts").then(
  (m) => m,
  () => null,
);
describe("totp.mjs (GH-224)", () => {
  it("gives the RFC 6238 test values (SHA-1, the last 6 of the 8-digit vectors)", () => {
    const secret = Buffer.from("12345678901234567890", "ascii");
    assert.equal(totpCode(secret, 59_000), "287082");
    assert.equal(totpCode(secret, 1_111_111_109_000), "081804");
    assert.equal(totpCode(secret, 1_234_567_890_000), "005924");
  });

  it("agrees with the api's own code for the smoke secret", { skip: apiLoads ? false : "apps/api totp.ts does not load here" }, () => {
    for (const now of [0, 59_000, Date.now(), Date.now() + 30_000]) {
      assert.equal(totpCode(SMOKE_STAFF.totpSecret, now), apiLoads.totpCode(SMOKE_STAFF.totpSecret, apiLoads.totpStep(now)));
    }
  });

  it("encrypts the fake secret the way the api reads it back (real encryptSecret, real hash)", { skip: apiLoads ? false : "apps/api does not load here" }, async () => {
    const key = Buffer.from(
      readFileSync(join(import.meta.dirname, "smoke.env"), "utf8").match(/^TOTP_KEY=(\S+)/m)[1],
      "base64",
    );
    const stored = apiLoads.encryptSecret(SMOKE_STAFF.totpSecret, key, SMOKE_STAFF.agent.id);
    assert.ok(apiLoads.decryptSecret(stored, key, SMOKE_STAFF.agent.id).equals(SMOKE_STAFF.totpSecret));
    const passwords = await import("../../../apps/api/src/auth/password.ts").then((m) => m, () => null);
    if (passwords) {
      const hash = await new passwords.Passwords().hash(SMOKE_STAFF.password);
      assert.match(hash, /^\$argon2id\$/);
      assert.equal(await new passwords.Passwords().verify(hash, SMOKE_STAFF.password), true);
    }
  });
});
