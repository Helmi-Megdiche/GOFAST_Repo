import { createHash, randomUUID } from "node:crypto";
import {
  CODE_LOCK_MS,
  CODE_MAX_ATTEMPTS,
  CODE_MAX_SENDS,
  CODE_MAX_SENDS_PER_DAY,
  CODE_MAX_WRONG,
  CODE_RESEND_DELAY_MS,
  CODE_SEND_DAY_MS,
  CODE_SEND_WINDOW_MS,
  CODE_VALIDITY_MS,
  CODE_VERIFIED_WINDOW_MS,
  CODE_WRONG_WINDOW_MS,
} from "@fastgo/domain";
import type { Redis } from "ioredis";
import type { Keys } from "./crypto.ts";

/**
 * `googleLink` (GH-212, the R103 join code) and `emailConfirm` (#213, a code sent by e-mail, whose subject is the address) are internal:
 * never asked for or checked through the public phone-check routes. So are `driverRegistration` (#189, the driver's first launch) and
 * `customerPhone` (BO-04, the code a caller reads to the agent) and `accountClose` (SEC4, R105, for an account with no password).
 */
export type Purpose =
  | "order"
  | "signUp"
  | "reset"
  | "googlePhone"
  | "appSignIn"
  | "teamJoin"
  | "googleLink"
  | "emailConfirm"
  | "driverRegistration"
  | "customerPhone"
  | "accountClose";

export type SendResult =
  { ok: true; expiresAt: number; resendAt: number } | { ok: false; retryAfterMs: number };

export type VerifyResult =
  | { ok: true; checkId: string; validUntil: number }
  | { ok: false; reason: "wrong" | "expired" | "noCode"; attemptsLeft: number }
  | { ok: false; reason: "locked"; retryAfterMs: number };

/**
 * Send: refuse while locked, while the last send is under the resend delay (for a phone, a send of any purpose, SEC1), after too many codes to this address in a day (#733,
 * all purposes), or after too many sends in the window. Otherwise store the HMAC of the new code (never the code). Only a code
 * that is stored is counted.
 * KEYS: hash, lock, sends, day, last. ARGV: now, codeMac, validity, resend, maxSends, sendWindow, maxPerDay, dayWindow.
 */
const SEND = `
local now = tonumber(ARGV[1])
local lock = redis.call('PTTL', KEYS[2])
if lock > 0 then return {'blocked', lock} end
local sentAt = tonumber(redis.call('GET', KEYS[5]))
if sentAt and now - sentAt < tonumber(ARGV[4]) then return {'blocked', tonumber(ARGV[4]) - (now - sentAt)} end
if tonumber(redis.call('GET', KEYS[4]) or '0') >= tonumber(ARGV[7]) then
  local ttl = redis.call('PTTL', KEYS[4])
  if ttl < 1 then ttl = tonumber(ARGV[8]) end
  return {'blocked', ttl}
end
local sends = tonumber(redis.call('GET', KEYS[3]) or '0')
if sends >= tonumber(ARGV[5]) then
  local ttl = redis.call('PTTL', KEYS[3])
  if ttl < 1 then ttl = tonumber(ARGV[6]) end
  return {'blocked', ttl}
end
if redis.call('INCR', KEYS[3]) == 1 then redis.call('PEXPIRE', KEYS[3], ARGV[6]) end
if redis.call('INCR', KEYS[4]) == 1 then redis.call('PEXPIRE', KEYS[4], ARGV[8]) end
local exp = now + tonumber(ARGV[3])
redis.call('SET', KEYS[5], ARGV[1], 'PX', ARGV[4])
redis.call('HSET', KEYS[1], 'code', ARGV[2], 'exp', exp, 'tries', 0)
redis.call('PEXPIRE', KEYS[1], ARGV[3])
return {'ok', exp, now + tonumber(ARGV[4])}
`;

/**
 * Verify. The tries counter is raised BEFORE the compare and in the same script, so parallel wrong
 * codes cannot get more than the allowed tries: the (max+1)th and later find the lock.
 * #732: the wrong codes are also counted apart from the code; at `maxWrong` the lock lasts until that count expires.
 * Not for `driverRegistration`: the database counts those and closes the registration, and staff who open it again start from zero.
 * KEYS: hash, lock, verified, wrong. ARGV: now, codeMac, maxTries, lockMs, verifiedTtl, binding, maxWrong, wrongWindow.
 */
const VERIFY = `
local now = tonumber(ARGV[1])
local lock = redis.call('PTTL', KEYS[2])
if lock > 0 then return {'locked', lock} end
if redis.call('EXISTS', KEYS[1]) == 0 then return {'noCode'} end
if now >= tonumber(redis.call('HGET', KEYS[1], 'exp')) then
  redis.call('DEL', KEYS[1])
  return {'expired'}
end
local tries = redis.call('HINCRBY', KEYS[1], 'tries', 1)
local max = tonumber(ARGV[3])
if tries > max then
  redis.call('SET', KEYS[2], '1', 'PX', ARGV[4])
  redis.call('DEL', KEYS[1])
  return {'locked', tonumber(ARGV[4])}
end
if redis.call('HGET', KEYS[1], 'code') == ARGV[2] then
  redis.call('DEL', KEYS[1])
  redis.call('SET', KEYS[3], ARGV[6], 'PX', ARGV[5])
  return {'ok'}
end
local wrong = redis.call('INCR', KEYS[4])
if wrong == 1 then redis.call('PEXPIRE', KEYS[4], ARGV[8]) end
local maxWrong = tonumber(ARGV[7])
local locked = 0
if tries >= max then locked = tonumber(ARGV[4]) end
if wrong >= maxWrong then locked = math.max(locked, redis.call('PTTL', KEYS[4]), 1) end
if locked > 0 then
  redis.call('SET', KEYS[2], '1', 'PX', locked)
  redis.call('DEL', KEYS[1])
end
return {'wrong', math.max(0, math.min(max - tries, maxWrong - wrong))}
`;

/** Phone checks (R101, R102): the code lives as an HMAC in Redis, bound to phone and purpose. */
export class PhoneChecks {
  constructor(
    private readonly redis: Redis,
    private readonly keys: Keys,
    private readonly now: () => number = Date.now,
  ) {}

  /** `scope` binds a code to more than the phone (GH-212: the join code to one Google `sub`). Absent for the public checks. */
  private slot(phone: string, purpose: Purpose, scope = "") {
    const m = this.keys.mac(
      "phone-check",
      scope ? `${phone}|${purpose}|${scope}` : `${phone}|${purpose}`,
    );
    return { hash: `pc:${m}`, lock: `pcl:${m}`, sends: `pcs:${m}`, wrong: `pcw:${m}`, binding: m };
  }

  private codeMac(phone: string, purpose: Purpose, code: string): string {
    return this.keys.mac("code", `${phone}|${purpose}|${code}`);
  }

  async send(phone: string, purpose: Purpose, code: string, scope = ""): Promise<SendResult> {
    const s = this.slot(phone, purpose, scope);
    const r = (await this.redis.eval(
      SEND,
      5,
      s.hash,
      s.lock,
      s.sends,
      // one count an address, whatever the purpose and the scope
      `pcd:${this.keys.mac("phone-check-day", phone)}`,
      // the same for the last SMS; an e-mail code (#213) waits for the ones of the same person only
      purpose === "emailConfirm"
        ? `pcm:${s.binding}`
        : `pcm:${this.keys.mac("phone-check-last", phone)}`,
      this.now(),
      this.codeMac(phone, purpose, code),
      CODE_VALIDITY_MS,
      CODE_RESEND_DELAY_MS,
      CODE_MAX_SENDS,
      CODE_SEND_WINDOW_MS,
      CODE_MAX_SENDS_PER_DAY,
      CODE_SEND_DAY_MS,
    )) as [string, number, number?];
    if (r[0] === "ok") return { ok: true, expiresAt: Number(r[1]), resendAt: Number(r[2]) };
    return { ok: false, retryAfterMs: Number(r[1]) };
  }

  async verify(phone: string, purpose: Purpose, code: string, scope = ""): Promise<VerifyResult> {
    const s = this.slot(phone, purpose, scope);
    const checkId = randomUUID();
    const now = this.now();
    const r = (await this.redis.eval(
      VERIFY,
      4,
      s.hash,
      s.lock,
      verifiedKey(checkId),
      s.wrong,
      now,
      this.codeMac(phone, purpose, code),
      CODE_MAX_ATTEMPTS,
      CODE_LOCK_MS,
      CODE_VERIFIED_WINDOW_MS,
      s.binding,
      purpose === "driverRegistration" ? Number.MAX_SAFE_INTEGER : CODE_MAX_WRONG,
      CODE_WRONG_WINDOW_MS,
    )) as [string, number?];
    switch (r[0]) {
      case "ok":
        return { ok: true, checkId, validUntil: now + CODE_VERIFIED_WINDOW_MS };
      case "locked":
        return { ok: false, reason: "locked", retryAfterMs: Number(r[1]) };
      case "wrong":
        return { ok: false, reason: "wrong", attemptsLeft: Number(r[1]) };
      case "expired":
        return { ok: false, reason: "expired", attemptsLeft: 0 };
      default:
        return { ok: false, reason: "noCode", attemptsLeft: 0 };
    }
  }

  /**
   * #181 (the guest order reads it before it decides) and GH-212. Looks at a verified check without using it: true when it is still valid for this phone and purpose (same binding as
   * `consume`). Nothing is deleted, so a later refusal does not cost the person a new SMS code (RV-22, GH-212 B1).
   */
  async peek(checkId: string, phone: string, purpose: Purpose, scope = ""): Promise<boolean> {
    const stored = await this.redis.get(verifiedKey(checkId));
    return stored !== null && stored === this.slot(phone, purpose, scope).binding;
  }

  /**
   * Uses a verified check, once. It is burnt even when it does not match this phone and purpose
   * (a `signUp` check cannot reset a password, and cannot be tried again for something else).
   */
  async consume(checkId: string, phone: string, purpose: Purpose, scope = ""): Promise<boolean> {
    const stored = await this.redis.getdel(verifiedKey(checkId));
    return stored !== null && stored === this.slot(phone, purpose, scope).binding;
  }
}

function verifiedKey(checkId: string): string {
  return `pcv:${createHash("sha256").update(checkId).digest("base64url")}`;
}
