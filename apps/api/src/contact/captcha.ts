import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { Redis } from "ioredis";

/** What GET /v1/captcha-challenges answers (contract `CaptchaChallenge`). */
export type CaptchaChallenge = {
  algorithm: "SHA-256";
  challenge: string;
  maxnumber: number;
  salt: string;
  signature: string;
};

/** A spent answer. `giveBack` makes it usable again, for a refusal that comes after the captcha check (RV-22). */
export type CaptchaSpend = { giveBack(): Promise<void> };

/**
 * GH-27 (supervisor 7675323764): the captcha behind one small interface, so the provider can change if spam gets through. `spend`
 * checks the answer and marks it used in one step (single use); null for any answer that is not accepted.
 */
export interface CaptchaVerifier {
  challenge(at: Date): Promise<CaptchaChallenge>;
  spend(answer: string, at: Date): Promise<CaptchaSpend | null>;
}

/** The answers already used, until their challenge expires. `claim` is atomic: of two callers with the same id, one gets a token. */
export interface UsedAnswers {
  claim(id: string, ttlMs: number): Promise<string | null>;
  release(id: string, token: string): Promise<void>;
}

/** Redis: SET NX PX. The key is the challenge's signature (an HMAC: nothing personal). */
export class RedisUsedAnswers implements UsedAnswers {
  constructor(private readonly redis: Redis) {}
  async claim(id: string, ttlMs: number): Promise<string | null> {
    const token = randomBytes(16).toString("hex");
    const ok = await this.redis.set(`captcha:used:${id}`, token, "PX", Math.max(1, ttlMs), "NX");
    return ok === "OK" ? token : null;
  }
  async release(id: string, token: string): Promise<void> {
    // Only the caller that claimed it gives it back (a later claim after expiry is not deleted).
    await this.redis.eval(
      "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0",
      1,
      `captcha:used:${id}`,
      token,
    );
  }
}

/** One process only: for the unit tests. */
export class MemoryUsedAnswers implements UsedAnswers {
  readonly used = new Map<string, { token: string; until: number }>();
  constructor(private readonly now: () => number = Date.now) {}
  async claim(id: string, ttlMs: number): Promise<string | null> {
    const e = this.used.get(id);
    if (e && e.until > this.now()) return null;
    const token = randomBytes(16).toString("hex");
    this.used.set(id, { token, until: this.now() + ttlMs });
    return token;
  }
  async release(id: string, token: string): Promise<void> {
    if (this.used.get(id)?.token === token) this.used.delete(id);
  }
}

const HEX64 = /^[0-9a-f]{64}$/;
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const hmac = (key: string, text: string) => createHmac("sha256", key).update(text).digest("hex");
const sameHex = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

type Payload = {
  algorithm: string;
  challenge: string;
  number: number;
  salt: string;
  signature: string;
};

/** The answer as the ALTCHA widget sends it (base64 of a JSON object), or null when it is not one. */
export function decodeAnswer(answer: string): Payload | null {
  if (answer.length > 2048 || !/^[A-Za-z0-9+/]+={0,2}$/.test(answer)) return null;
  let p: unknown;
  try {
    p = JSON.parse(Buffer.from(answer, "base64").toString("utf8"));
  } catch {
    return null;
  }
  if (!p || typeof p !== "object" || Array.isArray(p)) return null;
  const { algorithm, challenge, number, salt, signature } = p as Record<string, unknown>;
  if (
    typeof algorithm !== "string" ||
    typeof challenge !== "string" ||
    typeof number !== "number" ||
    typeof salt !== "string" ||
    typeof signature !== "string"
  )
    return null;
  return { algorithm, challenge, number, salt, signature };
}

/**
 * ALTCHA v1, self-hosted (MIT protocol, no third party, no cookie): a SHA-256 proof of work. challenge = sha256(salt + number),
 * signature = HMAC-SHA256(key, challenge), and the salt carries `?expires=<unix seconds>&`, so the expiry is signed too. Built with
 * node:crypto (the npm altcha-lib 2.x speaks the v2 protocol); captcha.test.ts checks it against altcha-lib 1.4.1, the v1 reference.
 * Stricter than the reference: an answer without `expires` is refused (the reference accepts it forever), and only SHA-256 is accepted.
 */
export class AltchaCaptcha implements CaptchaVerifier {
  constructor(
    private readonly d: {
      hmacKey: string;
      ttlMs: number;
      maxNumber: number;
      used: UsedAnswers;
      randomHex?: () => string;
      randomNumber?: (max: number) => number;
    },
  ) {
    if (d.hmacKey.length < 32) throw new Error("ALTCHA_HMAC_KEY must have at least 32 characters");
  }

  async challenge(at: Date): Promise<CaptchaChallenge> {
    const expires = Math.floor((at.getTime() + this.d.ttlMs) / 1000);
    const salt = `${this.d.randomHex?.() ?? randomBytes(12).toString("hex")}?expires=${expires}&`;
    const number = this.d.randomNumber?.(this.d.maxNumber) ?? randomInt(this.d.maxNumber + 1);
    const challenge = sha256(salt + number);
    return {
      algorithm: "SHA-256",
      challenge,
      maxnumber: this.d.maxNumber,
      salt,
      signature: hmac(this.d.hmacKey, challenge),
    };
  }

  /** The expiry (ms) a valid answer carries, or null. Does not spend it. */
  check(answer: string, at: Date): number | null {
    const p = decodeAnswer(answer);
    if (!p || p.algorithm !== "SHA-256") return null;
    if (!HEX64.test(p.challenge) || !HEX64.test(p.signature)) return null;
    if (!Number.isSafeInteger(p.number) || p.number < 0 || p.number > this.d.maxNumber) return null;
    if (p.salt.length > 200) return null;
    const query = p.salt.split("?")[1];
    if (query === undefined) return null;
    const expires = new URLSearchParams(query).get("expires");
    if (expires === null || !/^[0-9]{1,12}$/.test(expires)) return null;
    const until = Number(expires) * 1000;
    if (until <= at.getTime()) return null;
    if (!sameHex(sha256(p.salt + p.number), p.challenge)) return null;
    if (!sameHex(hmac(this.d.hmacKey, p.challenge), p.signature)) return null;
    return until;
  }

  async spend(answer: string, at: Date): Promise<CaptchaSpend | null> {
    const until = this.check(answer, at);
    if (until === null) return null;
    const id = (decodeAnswer(answer) as Payload).signature;
    // The record outlives the challenge by a minute, so an api whose clock is a little behind cannot accept the answer again.
    const token = await this.d.used.claim(id, until - at.getTime() + USED_MARGIN_MS);
    if (token === null) return null;
    return { giveBack: () => this.d.used.release(id, token) };
  }
}

const USED_MARGIN_MS = 60_000;

/** For the unit tests of the service: `ok-*` answers pass once each. */
export class FakeCaptcha implements CaptchaVerifier {
  readonly spent = new Set<string>();
  async challenge(): Promise<CaptchaChallenge> {
    return {
      algorithm: "SHA-256",
      challenge: "0".repeat(64),
      maxnumber: 1,
      salt: "s?expires=1&",
      signature: "0".repeat(64),
    };
  }
  async spend(answer: string): Promise<CaptchaSpend | null> {
    if (!answer.startsWith("ok-") || this.spent.has(answer)) return null;
    this.spent.add(answer);
    return { giveBack: async () => void this.spent.delete(answer) };
  }
}
