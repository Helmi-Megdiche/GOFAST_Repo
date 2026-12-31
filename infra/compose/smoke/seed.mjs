// Seed of the full-stack smoke run (GH-183). Fake data only. It creates, through the real API, the accounts the
// smoke tests sign in with (a customer and a merchant), and does nothing for one that already signs in (run it
// twice: same state).
// The code is read from the outbox with sms-code.sh, so the stack runs without the worker (`--scale worker=0`).
// GH-224: it also creates fake staff accounts (admin, agent, logistics, cashier, accountant,
// operations, customer_service) with a password and a second factor, for the
// real-stack tests of the staff routes (T60, DR03). See seedStaff below.
// Usage: node smoke/seed.mjs [api base, default http://127.0.0.1:14000] [env file, default .env.example]
// Prints one JSON line: { "phone", "password", "created", "merchant": { "phone", "password", "created" },
// "staff": { "admin": { id, email, created }, "agent": {...}, "logistics": {...}, "cashier": {...}, "accountant": {...},
// "operations": {...}, "customer_service": {...} } }.
// The values are fake and public (this repo is public); the TOTP secret is not printed.
// NEVER run the seed with the worker running or a real SMS provider: +21621 is a real Tunisian mobile range, and only
// the stopped worker keeps the code in the outbox instead of sending it. The seed checks the worker first and stops.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const base = process.argv[2] ?? "http://127.0.0.1:14000";
const envFile = process.argv[3] ?? ".env.example";
const composeDir = join(here, "..");

// Fake test account: the +21621 range the README already uses for the laptop run.
export const SMOKE_ACCOUNT = Object.freeze({
  phone: "+21621000090",
  password: "smoke-fake-password-1",
  name: "Client Smoke",
});

// The fake merchant (PRO space). The API makes its company from `name`; it has no contract until the delivery day approves one.
export const SMOKE_MERCHANT = Object.freeze({
  phone: "+21621000093",
  password: "smoke-fake-merchant-password-1",
  name: "Boutique Smoke",
});

/**
 * GH-224: the fake staff of the smoke stack. Fixed ids, so a second run finds them (and `--by` names the admin). The password
 * and the TOTP secret are fake and public (this repo is public); the secret is encrypted with the smoke env's own fake
 * TOTP_KEY, which production refuses. The e-mail domain is the reserved @fastgo.example.
 */
export const SMOKE_STAFF = Object.freeze({
  password: "smoke-fake-staff-password-1",
  // 20 bytes, the size of a real secret. Fake, public.
  totpSecret: Buffer.from("smoke-fake-totp-key!", "ascii"),
  admin: Object.freeze({
    id: "5a0c0000-0000-4000-8000-0000000000a1",
    role: "admin",
    name: "Admin Smoke",
    email: "admin.smoke@fastgo.example",
  }),
  agent: Object.freeze({
    id: "5a0c0000-0000-4000-8000-0000000000a2",
    role: "agent",
    name: "Agent Smoke",
    email: "agent.smoke@fastgo.example",
  }),
  // The delivery day: each step is done by the role the cahier gives it.
  logistics: Object.freeze({
    id: "5a0c0000-0000-4000-8000-0000000000a3",
    role: "logistics",
    name: "Logistique Smoke",
    email: "logistics.smoke@fastgo.example",
  }),
  cashier: Object.freeze({
    id: "5a0c0000-0000-4000-8000-0000000000a4",
    role: "cashier",
    name: "Caisse Smoke",
    email: "cashier.smoke@fastgo.example",
  }),
  accountant: Object.freeze({
    id: "5a0c0000-0000-4000-8000-0000000000a5",
    role: "accountant",
    name: "Comptable Smoke",
    email: "accountant.smoke@fastgo.example",
  }),
  // The money rehearsal: the roles that approve (R803) and that answer claims.
  operations: Object.freeze({
    id: "5a0c0000-0000-4000-8000-0000000000a6",
    role: "operations",
    name: "Exploitation Smoke",
    email: "operations.smoke@fastgo.example",
  }),
  customerService: Object.freeze({
    id: "5a0c0000-0000-4000-8000-0000000000a7",
    role: "customer_service",
    name: "Service Client Smoke",
    email: "support.smoke@fastgo.example",
  }),
});

/** The value of KEY in the env file (compose syntax: no export, optional quotes, trailing comment after a space). */
function envValue(key) {
  const line = readFileSync(resolve(composeDir, envFile), "utf8")
    .split(/\r?\n/)
    .find((l) => new RegExp(`^\\s*${key}\\s*=`).test(l));
  return line
    ?.slice(line.indexOf("=") + 1)
    .replace(/\s+#.*$/, "")
    .trim()
    .replace(/^["']|["']$/g, "");
}

/**
 * The site origin the api expects on a write (#192): SITE_URL of the env file, which is also the browser's address.
 * The env path is read like docker and sms-code.sh read it: relative to infra/compose.
 */
function siteOrigin(apiBase) {
  const line = readFileSync(resolve(composeDir, envFile), "utf8")
    .split(/\r?\n/)
    .find((l) => /^\s*SITE_URL\s*=/.test(l));
  const value = line?.slice(line.indexOf("=") + 1).trim().replace(/^["']|["']$/g, "");
  return value || new URL(apiBase).origin;
}

/**
 * One JSON call. node:http(s), not fetch: Caddy's certificate is its own (`tls internal`), and fetch cannot be told to
 * accept it without a package. Only an https address on this machine skips the certificate check: the stack is fake
 * data on localhost, and the seed has no other way to talk to Caddy.
 */
function request(apiBase, method, path, body) {
  const url = new URL(path, apiBase);
  const lib = url.protocol === "https:" ? https : http;
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const headers = { "content-type": "application/json", accept: "application/json", origin: siteOrigin(apiBase) };
  if (payload !== undefined) headers["content-length"] = Buffer.byteLength(payload);
  return new Promise((done, fail) => {
    const req = lib.request(
      url,
      { method, headers, ...(url.protocol === "https:" && local ? { rejectUnauthorized: false } : {}) },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => {
          try {
            done({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : null });
          } catch (error) {
            fail(error);
          }
        });
      },
    );
    req.on("error", fail);
    req.end(payload);
  });
}

/**
 * execFileSync with a short error: the message names the step and the exit status, never the command line or the SQL (they can
 * hold a password hash or a secret), and the child's stderr is not passed through.
 */
function run(step, command, args, options = {}) {
  try {
    return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options });
  } catch (error) {
    throw new Error(`${step} failed${error?.status != null ? ` (exit ${error.status})` : ""}`);
  }
}

function smsCode(phone, purpose) {
  // Through bash, not the script itself: Windows cannot run a .sh file directly (spawn EFTYPE); Git Bash's bash can.
  return run("reading the SMS code", "bash", [join(here, "sms-code.sh"), phone, purpose, envFile]).trim();
}

/** The services running in this compose project; throws when docker cannot answer (then nothing is seeded). */
function runningServices() {
  const out = run("docker compose ps", "docker", ["compose", "--env-file", envFile, "ps", "--status", "running", "--services"], {
    cwd: composeDir,
  });
  return out.split("\n").map((line) => line.trim()).filter(Boolean);
}

const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

/** One SQL statement through psql in the compose network, as `user` (fake password from the env file). Returns stdout. */
function psql(user, sql) {
  const password = { postgres: envValue("POSTGRES_PASSWORD"), fastgo_migrator: envValue("FASTGO_MIGRATOR_PASSWORD") }[user];
  if (!password) throw new Error(`no password for ${user} in ${envFile}`);
  const host = "postgres"; // direct to PostgreSQL, like the migrate service: never PgBouncer for the operator
  // The password goes through the environment of the docker client (a bare `-e PGPASSWORD`), never through the arguments.
  return run(
    `the database step as ${user}`,
    "docker",
    ["compose", "--env-file", envFile, "run", "--rm", "-T", "--no-deps", "-e", "PGPASSWORD", "--entrypoint", "psql",
      "db-setup", "-h", host, "-U", user, "-d", "fastgo", "-v", "ON_ERROR_STOP=1", "-Atc", sql],
    { cwd: composeDir, env: { ...process.env, PGPASSWORD: password } },
  );
}

/** NODE_ENV of the running api (compose passes APP_ENV under that name), "" when docker cannot say. */
function runningApiEnv() {
  try {
    return run("docker compose exec", "docker", ["compose", "--env-file", envFile, "exec", "-T", "api", "printenv", "NODE_ENV"], {
      cwd: composeDir,
    }).trim();
  } catch {
    return "";
  }
}

/** The api code that makes a password hash and a stored TOTP secret: the real modules, loaded only when staff is created. */
async function apiCode() {
  const src = (file) => pathToFileURL(resolve(here, "../../../apps/api/src/auth", file)).href;
  let Passwords, encryptSecret, parseTotpKey;
  try {
    ({ Passwords } = await import(src("password.ts")));
    ({ encryptSecret, parseTotpKey } = await import(src("totp.ts")));
  } catch {
    throw new Error("the staff seed needs Node 24 (type stripping) and pnpm install");
  }
  const passwords = new Passwords();
  return {
    hash: (password) => passwords.hash(password),
    encrypt: (secret, accountId) => encryptSecret(secret, parseTotpKey(envValue("TOTP_KEY") ?? ""), accountId),
  };
}

/** A 429 means several runs in a minute: say so plainly in the smoke job's log. */
function answered(step, status) {
  return new Error(status === 429 ? `${step} answered 429: rate limited, wait a minute and run again` : `${step} answered ${status}`);
}

/**
 * The guard of both seeds: only the local smoke stack. The env file must say SITE_URL is a localhost origin and that the
 * `setup` compose profile is on (the smoke env has it; the staging example does not, and 127.0.0.1 passes on the staging
 * host), the api address must be local, and the env file must not say APP_ENV=production, nor the running api NODE_ENV=production.
 * `env(key)` reads the env file; `appEnv()` asks the running api. Both are injectable for the tests.
 */
function assertLocalSmoke(apiBase, env = envValue, appEnv = runningApiEnv) {
  if (!LOCAL_HOSTS.includes(new URL(apiBase).hostname)) throw new Error(`refused: ${apiBase} is not a local address`);
  let siteHost = "";
  try {
    siteHost = new URL(env("SITE_URL") ?? "").hostname;
  } catch {
    // not a URL: refused below
  }
  if (!LOCAL_HOSTS.includes(siteHost)) throw new Error("refused: SITE_URL in the env file is not a localhost origin");
  const profiles = (env("COMPOSE_PROFILES") ?? "").split(",").map((p) => p.trim());
  if (!profiles.includes("setup")) throw new Error("refused: COMPOSE_PROFILES in the env file does not include setup (not the smoke stack)");
  if (/^production$/i.test(env("APP_ENV") ?? "") || appEnv() === "production") throw new Error("refused: APP_ENV=production");
}

/** `options` exist for the tests (a stub api, no docker); a run from the command line uses the defaults. */
export async function seed(options = {}) {
  const { base: apiBase = base, services = runningServices, code: readCode = smsCode, env = envValue, appEnv = () => "" } = options;
  assertLocalSmoke(apiBase, env, appEnv);
  const call = (method, path, body) => request(apiBase, method, path, body);
  if (services().includes("worker")) {
    throw new Error("the worker is running: stop it (--scale worker=0), or the code would go to a real phone");
  }
  const customer = await ensureAccount(call, readCode, "customer", SMOKE_ACCOUNT);
  const merchant = await ensureAccount(call, readCode, "merchant", SMOKE_MERCHANT);
  return { ...customer, merchant };
}

/** Signs in, or signs up with the code of the outbox when the account does not exist yet. */
async function ensureAccount(call, readCode, kind, { phone, password, name }) {
  const signIn = await call("POST", "/v1/sessions", { identifier: phone, password });
  if (signIn.status === 201) return { phone, password, created: false };
  if (signIn.status !== 401) throw answered("sign-in", signIn.status);

  const sent = await call("POST", "/v1/phone-checks", { phone, purpose: "signUp" });
  if (sent.status !== 202) throw answered("phone check", sent.status);
  const code = readCode(phone, "signUp");
  const verified = await call("POST", "/v1/phone-checks/verify", { phone, purpose: "signUp", code });
  if (verified.status !== 200) throw answered("verify", verified.status);
  const signUp = await call("POST", "/v1/accounts", {
    kind,
    name,
    phone,
    phone_check_id: verified.json.phone_check_id,
    password,
    locale: "fr",
    terms_accepted: true,
  });
  if (signUp.status !== 201) throw new Error(`sign-up answered ${signUp.status} ${JSON.stringify(signUp.json?.error?.fields ?? [])}`);
  return { phone, password, created: true };
}

/**
 * GH-224: the staff accounts of SMOKE_STAFF, only through operator paths that exist: the superuser of the compose database (the login that
 * db-setup uses) inserts the account rows, because the app and the migrator have no INSERT right on core.accounts (no policy);
 * the migrator login enrols them with core.staff_totp_enrol, the definer that `staff:totp enrol` calls (the admin first, with no
 * --by, as the first setup; the others by the admin). `staff:totp enrol` itself makes a random secret; the smoke test must know
 * the secret, so the same definer is called with the fixed fake one, encrypted by the same api code. No API route, no change to
 * the sign-in. The password hash is made by the api's own Passwords class. Run twice, it changes nothing.
 * `options` exist for the tests: `sql(user, statement)`, `hash`, `encrypt`, `appEnv`, `env`.
 */
export async function seedStaff(options = {}) {
  const { base: apiBase = base, sql = psql, appEnv = runningApiEnv, env = envValue } = options;
  assertLocalSmoke(apiBase, env, appEnv);
  const { password, totpSecret, ...people } = SMOKE_STAFF;
  // The admin first: it enrols the others.
  const staff = Object.values(people);
  const { admin } = people;
  const ids = staff.map((who) => who.id);
  const state = new Map(
    sql(
      "postgres",
      `select a.id || ' ' || (t.account_id is not null) from core.accounts a left join core.staff_totp t on t.account_id = a.id where a.id in ('${ids.join("','")}')`,
    )
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => line.split(" ")),
  );
  const result = {};
  if (staff.every((who) => state.get(who.id) === "true")) {
    return Object.fromEntries(staff.map(({ id, role, email }) => [role, { id, email, created: false }]));
  }
  const code = options.hash && options.encrypt ? options : await apiCode();
  for (const who of staff) {
    const exists = state.has(who.id);
    result[who.role] = { id: who.id, email: who.email, created: !exists || state.get(who.id) !== "true" };
    if (!exists) {
      const hash = await code.hash(password);
      if (!/^\$argon2id\$[A-Za-z0-9$=,+/]+$/.test(hash)) throw new Error("unexpected password hash shape");
      sql(
        "postgres",
        `insert into core.accounts (id, kind, role, full_name, email, password_hash, phone_verified_at, status) values ('${who.id}', 'staff', '${who.role}', '${who.name}', '${who.email}', '${hash}', now(), 'active') on conflict (id) do nothing`,
      );
    }
  }
  // Admin first, with no --by (the first setup); the others by the admin. An account already enrolled is left alone.
  for (const who of staff) {
    const by = who === admin ? null : admin.id;
    if (state.get(who.id) === "true") continue;
    const secretHex = code.encrypt(totpSecret, who.id).toString("hex");
    if (!/^[0-9a-f]+$/.test(secretHex)) throw new Error("unexpected encrypted secret shape");
    sql(
      "fastgo_migrator",
      `select core.staff_totp_enrol('${who.id}'::uuid, decode('${secretHex}', 'hex'), ${by ? `'${by}'::uuid` : "null::uuid"})`,
    );
  }
  return result;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  seed()
    .then(async (r) => console.log(JSON.stringify({ ...r, staff: await seedStaff() })))
    .catch((e) => {
      console.error(`seed: ${e.message}`);
      process.exit(1);
    });
}
