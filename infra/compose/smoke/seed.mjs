// Seed of the full-stack smoke run (GH-183). Fake data only. It creates, through the real API, the one account the
// smoke tests sign in with, and does nothing if that account already signs in (run it twice: same state).
// The code is read from the outbox with sms-code.sh, so the stack runs without the worker (`--scale worker=0`).
// Usage: node smoke/seed.mjs [api base, default http://127.0.0.1:14000] [env file, default .env.example]
// Prints one JSON line: { "phone", "password", "created" }. The values are fake and public (this repo is public).
// NEVER run the seed with the worker running or a real SMS provider: +21621 is a real Tunisian mobile range, and only
// the stopped worker keeps the code in the outbox instead of sending it. The seed checks the worker first and stops.
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const base = process.argv[2] ?? "http://127.0.0.1:14000";
const envFile = process.argv[3] ?? ".env.example";

// Fake test account: the +21621 range the README already uses for the laptop run.
export const SMOKE_ACCOUNT = Object.freeze({
  phone: "+21621000090",
  password: "smoke-fake-password-1",
  name: "Client Smoke",
});

async function call(method, path, body) {
  const res = await fetch(new URL(path, base), {
    method,
    headers: { "content-type": "application/json", accept: "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

function smsCode(phone, purpose) {
  return execFileSync(join(here, "sms-code.sh"), [phone, purpose, envFile], { encoding: "utf8" }).trim();
}

/** The services running in this compose project; throws when docker cannot answer (then nothing is seeded). */
function runningServices() {
  const out = execFileSync("docker", ["compose", "--env-file", envFile, "ps", "--status", "running", "--services"], {
    cwd: join(here, ".."),
    encoding: "utf8",
  });
  return out.split("\n").map((line) => line.trim()).filter(Boolean);
}

/** A 429 means several runs in a minute: say so plainly in the smoke job's log. */
function answered(step, status) {
  return new Error(status === 429 ? `${step} answered 429: rate limited, wait a minute and run again` : `${step} answered ${status}`);
}

export async function seed() {
  const { phone, password, name } = SMOKE_ACCOUNT;
  if (runningServices().includes("worker")) {
    throw new Error("the worker is running: stop it (--scale worker=0), or the code would go to a real phone");
  }
  const signIn = await call("POST", "/v1/sessions", { identifier: phone, password });
  if (signIn.status === 201) return { phone, password, created: false };
  if (signIn.status !== 401) throw answered("sign-in", signIn.status);

  const sent = await call("POST", "/v1/phone-checks", { phone, purpose: "signUp" });
  if (sent.status !== 202) throw answered("phone check", sent.status);
  const code = smsCode(phone, "signUp");
  const verified = await call("POST", "/v1/phone-checks/verify", { phone, purpose: "signUp", code });
  if (verified.status !== 200 && verified.status !== 201) throw answered("verify", verified.status);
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
