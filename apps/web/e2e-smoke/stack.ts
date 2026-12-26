import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";

/**
 * What the smoke tests need from the stack outside the browser (GH-183): the seed account, the SMS code waiting in
 * core.outbox, and the saved sessions. Fake data only. The worker must not run (the stack starts with
 * `--scale worker=0`), or it sends the SMS and empties the code. The delivery day alone starts it, once its codes are
 * read, and stops it at its end (startWorker, stopWorker).
 */

const SMS_CODE_SH = path.resolve(__dirname, "../../../infra/compose/smoke/sms-code.sh");
const SEED_MJS = path.resolve(__dirname, "../../../infra/compose/smoke/seed.mjs");
const TOTP_MJS = path.resolve(__dirname, "../../../infra/compose/smoke/totp.mjs");
const RECIPIENT_LINK_SH = path.resolve(path.dirname(SMS_CODE_SH), "recipient-link.sh");
const DAYS_AGO_SH = path.resolve(path.dirname(SMS_CODE_SH), "days-ago.sh");
const COMPOSE_DIR = path.dirname(path.dirname(SMS_CODE_SH));
/** The env file of the stack, relative to infra/compose (sms-code.sh and docker compose read it from there). */
const ENV_FILE = process.env.SMOKE_ENV_FILE ?? "smoke/smoke.env";

/** Saved sessions (git-ignored): the seed account's from SMK-02, and the sign-up account's from SMK-01. */
export const AUTH_DIR = path.join(__dirname, ".auth");
export const SEED_STATE = path.join(AUTH_DIR, "seed.json");
export const SIGNUP_STATE = path.join(AUTH_DIR, "signup.json");
/** The seeded admin's back-office session (apps.spec.ts, SMK-18). */
export const ADMIN_STATE = path.join(AUTH_DIR, "admin.json");
/** The phone made by SMK-01, so SMK-08 closes that account and no other. No password: it is a constant below. */
export const SIGNUP_ACCOUNT_FILE = path.join(AUTH_DIR, "signup-account.json");
export const SIGNUP_PASSWORD = "smoke-fake-password-2";
export const SIGNUP_NAME = "Nour Smoke";

export function ensureAuthDir() {
  mkdirSync(AUTH_DIR, { recursive: true });
}

export type SeedAccount = { phone: string; password: string; name: string };

/** The seed's own account: read from seed.mjs, not copied here. */
export async function seedAccount(): Promise<SeedAccount> {
  const seed = (await import(pathToFileUrl(SEED_MJS))) as {
    SMOKE_ACCOUNT: SeedAccount;
  };
  return seed.SMOKE_ACCOUNT;
}

/** The seed's merchant, read from seed.mjs too. `name` is also its company's name. */
export async function seedMerchant(): Promise<SeedAccount> {
  const seed = (await import(pathToFileUrl(SEED_MJS))) as { SMOKE_MERCHANT: SeedAccount };
  return seed.SMOKE_MERCHANT;
}

function pathToFileUrl(file: string): string {
  const normalized = file.replace(/\\/g, "/");
  return `file://${normalized.startsWith("/") ? "" : "/"}${normalized}`;
}

/**
 * A phone for this run: +216210000 and two digits from 10 to 89 (never the seed's 90). Two runs a second apart on
 * a kept database could meet; `docker compose down -v` between runs avoids it (and SMK-08 closes the account).
 */
export function signUpPhone(): string {
  return `+216210000${10 + (Math.floor(Date.now() / 1000) % 80)}`;
}

/**
 * A phone for this run's driver (SMK-19): +216217 and five digits of the clock, away from every other range above. The
 * account stays in a kept database, so the same number comes back only after 100 000 s (then createDriver answers phoneTaken).
 */
export function driverPhone(): string {
  return `+216217${String(Math.floor(Date.now() / 1000) % 100_000).padStart(5, "0")}`;
}

/**
 * A phone for this run's new merchant (money.spec.ts): +216218 and five digits of the clock, away from every other range
 * above. COD payouts and monthly drafts are unique per company and period, so each run needs a company of its own.
 */
export function merchantPhone(): string {
  return `+216218${String(Math.floor(Date.now() / 1000) % 100_000).padStart(5, "0")}`;
}

/** +21621000090 as a person types it: +216 21 000 090. */
export const typed = (phone: string) =>
  phone.replace(/^(\+216)(\d{2})(\d{3})(\d{3})$/, "$1 $2 $3 $4");

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/**
 * The latest code waiting for `phone` (smoke/sms-code.sh, which asks the database through docker compose). The
 * request that sends it has already answered when this is called, but the script takes a few seconds to start,
 * so a "no code waits" (exit 1) is tried again a few times; any other failure stops at once.
 */
export async function smsCode(phone: string, purpose: string, tries = 5): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    try {
      const out = execFileSync(
        "bash",
        [SMS_CODE_SH.replace(/\\/g, "/"), phone, purpose, ENV_FILE],
        { cwd: COMPOSE_DIR, encoding: "utf8", timeout: 90_000, stdio: ["ignore", "pipe", "pipe"] },
      );
      return out.trim();
    } catch (error) {
      const failure = error as { status?: number | null; stderr?: Buffer | string };
      if (failure.status !== 1 || attempt >= tries) {
        throw new Error(
          `sms-code.sh ${phone} ${purpose} failed (exit ${failure.status ?? "?"}): ${String(failure.stderr ?? error)}`,
          { cause: error },
        );
      }
      await sleep(1_000);
    }
  }
}

export type StaffAccount = { id: string; role: string; name: string; email: string };
export type SmokeStaff = {
  password: string;
  totpSecret: Buffer;
  admin: StaffAccount;
  agent: StaffAccount;
  logistics: StaffAccount;
  cashier: StaffAccount;
  accountant: StaffAccount;
  operations: StaffAccount;
  customerService: StaffAccount;
};

/** The back office's own host: staff sign in there only (T60, the smoke stack runs with STAFF_ACCESS=backoffice). */
export const BACKOFFICE_URL = new URL(process.env.SMOKE_BACKOFFICE_URL ?? "https://localhost:18444")
  .origin;

/** The fake staff the seed creates (GH-224): read from seed.mjs, not copied here. Fake and public values. */
export async function seedStaff(): Promise<SmokeStaff> {
  const seed = (await import(pathToFileUrl(SEED_MJS))) as { SMOKE_STAFF: SmokeStaff };
  return seed.SMOKE_STAFF;
}

/** The code the authenticator app of a seeded staff member shows now (RFC 6238, smoke/totp.mjs). */
export async function staffCode(secret: Buffer, nowMs = Date.now()): Promise<string> {
  const totp = (await import(pathToFileUrl(TOTP_MJS))) as {
    totpCode: (secret: Buffer, nowMs: number) => string;
  };
  return totp.totpCode(secret, nowMs);
}

function compose(...args: string[]) {
  execFileSync("docker", ["compose", "--env-file", ENV_FILE, ...args], {
    cwd: COMPOSE_DIR,
    encoding: "utf8",
    timeout: 120_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** The worker publishes the live events, offers a mission again and sends the SMS (which empties the codes). */
export const startWorker = () =>
  compose("up", "-d", "--no-build", "--no-deps", "--wait", "--wait-timeout", "90", "worker");
export const stopWorker = () => compose("stop", "worker");

/** What smoke/days-ago.sh can move back: a counted cash session, a monthly draft's month, or a claim. */
export type Aged = "cash-session" | "invoice-draft" | "claim";

/** Moves the stored dates of one thing back (smoke/days-ago.sh), as the API's integration tests do. */
export function daysAgo(kind: Aged, id: string): void {
  execFileSync("bash", [DAYS_AGO_SH.replace(/\\/g, "/"), kind, id, ENV_FILE], {
    cwd: COMPOSE_DIR,
    encoding: "utf8",
    timeout: 90_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** The token of a recipient's personal link for this order (smoke/recipient-link.sh, as the worker makes it). */
export function recipientToken(orderId: string): string {
  return execFileSync("bash", [RECIPIENT_LINK_SH.replace(/\\/g, "/"), orderId, ENV_FILE], {
    cwd: COMPOSE_DIR,
    encoding: "utf8",
    timeout: 90_000,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}
