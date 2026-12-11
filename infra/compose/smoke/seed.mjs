// Seed of the full-stack smoke run (GH-183). Fake data only. It creates, through the real API, the one account the
// smoke tests sign in with, and does nothing if that account already signs in (run it twice: same state).
// The code is read from the outbox with sms-code.sh, so the stack runs without the worker (`--scale worker=0`).
// Usage: node smoke/seed.mjs [api base, default http://127.0.0.1:14000] [env file, default .env.example]
// Prints one JSON line: { "phone", "password", "created" }. The values are fake and public (this repo is public).
// NEVER run the seed with the worker running or a real SMS provider: +21621 is a real Tunisian mobile range, and only
// the stopped worker keeps the code in the outbox instead of sending it. The seed checks the worker first and stops.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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

function smsCode(phone, purpose) {
  // Through bash, not the script itself: Windows cannot run a .sh file directly (spawn EFTYPE); Git Bash's bash can.
  return execFileSync("bash", [join(here, "sms-code.sh"), phone, purpose, envFile], { encoding: "utf8" }).trim();
}

/** The services running in this compose project; throws when docker cannot answer (then nothing is seeded). */
function runningServices() {
  const out = execFileSync("docker", ["compose", "--env-file", envFile, "ps", "--status", "running", "--services"], {
    cwd: composeDir,
    encoding: "utf8",
  });
  return out.split("\n").map((line) => line.trim()).filter(Boolean);
}

/** A 429 means several runs in a minute: say so plainly in the smoke job's log. */
function answered(step, status) {
  return new Error(status === 429 ? `${step} answered 429: rate limited, wait a minute and run again` : `${step} answered ${status}`);
}

/** `options` exist for the tests (a stub api, no docker); a run from the command line uses the defaults. */
export async function seed(options = {}) {
  const { phone, password, name } = SMOKE_ACCOUNT;
  const { base: apiBase = base, services = runningServices, code: readCode = smsCode } = options;
  const call = (method, path, body) => request(apiBase, method, path, body);
  if (services().includes("worker")) {
    throw new Error("the worker is running: stop it (--scale worker=0), or the code would go to a real phone");
  }
  const signIn = await call("POST", "/v1/sessions", { identifier: phone, password });
  if (signIn.status === 201) return { phone, password, created: false };
  if (signIn.status !== 401) throw answered("sign-in", signIn.status);

  const sent = await call("POST", "/v1/phone-checks", { phone, purpose: "signUp" });
  if (sent.status !== 202) throw answered("phone check", sent.status);
  const code = readCode(phone, "signUp");
  const verified = await call("POST", "/v1/phone-checks/verify", { phone, purpose: "signUp", code });
  if (verified.status !== 200) throw answered("verify", verified.status);
  const signUp = await call("POST", "/v1/accounts", {
    kind: "customer",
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

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  seed().then(
    (r) => console.log(JSON.stringify(r)),
    (e) => {
      console.error(`seed: ${e.message}`);
      process.exit(1);
    },
  );
}
