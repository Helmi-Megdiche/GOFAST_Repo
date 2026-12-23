import type { AppOptions } from "../app.module.ts";
import { ipKey } from "../auth/ip.ts";
import { Keys } from "../auth/crypto.ts";
import { RateLimiter } from "../auth/rate-limit.ts";
import type { Redis } from "../auth/redis.ts";
import type { Db } from "../db/index.ts";
import type { FileStore } from "../files/file-store.ts";
import { UploadCeiling, type UploadCeilings } from "../files/upload-ceiling.ts";
import { MULTIPART_IP_GATE, type MultipartIpGate } from "../http/tokens.ts";
import { PROVISIONAL } from "../provisional.ts";
import { AltchaCaptcha, type CaptchaVerifier, RedisUsedAnswers } from "./captcha.ts";
import { ContactController } from "./contact.controller.ts";
import { ContactRepo } from "./contact.repo.ts";
import { ContactService } from "./contact.service.ts";

/** The captcha of the public forms (the contact form and the driver application build it the same way). */
export function captchaVerifier(deps: { altchaHmacKey: string; redis: Redis }): CaptchaVerifier {
  return new AltchaCaptcha({
    hmacKey: deps.altchaHmacKey,
    ttlMs: PROVISIONAL.captchaTtlMinutes * 60_000,
    maxNumber: PROVISIONAL.captchaMaxNumber,
    used: new RedisUsedAnswers(deps.redis),
  });
}

/** What GH-27 adds to the HTTP app: the contact form (FE-06) and its captcha. */
/**
 * Review S1 (b): the per-IP count of multipart POSTs, made before the body is read; the key is a keyed hash of the IP. One count per
 * operation: behind a shared address, claim files (GH-413) never use up the public contact form's.
 */
export function multipartIpGate(limiter: RateLimiter, keys: Keys): MultipartIpGate {
  return async (ip, operationId) => {
    const rule = PROVISIONAL.multipartReadsPerIp;
    const r = await limiter.hit(
      `rl:multipart-ip:${operationId}:${keys.mac("multipart-ip", ipKey(ip))}`,
      rule.limit,
      rule.windowMs,
    );
    return { allowed: r.allowed, retryAfterMs: r.retryAfterMs };
  };
}

export function contactOptions(deps: {
  db: Db;
  redis: Redis;
  authSecret: string;
  altchaHmacKey: string;
  files: FileStore;
  /** Tests may pass their own (a smaller `maxNumber`). */
  captcha?: CaptchaVerifier;
  now?: () => Date;
  /** #497: tests may pass smaller ones. */
  uploadCeilings?: UploadCeilings;
}): Pick<AppOptions, "controllers" | "providers"> {
  const keys = new Keys(deps.authSecret);
  const captcha = deps.captcha ?? captchaVerifier(deps);
  const limiter = new RateLimiter(deps.redis);
  // Review S1 (b): counted before the body is read; the key is a keyed hash of the IP (no IP readable in Redis).
  const ipGate = multipartIpGate(limiter, keys);
  const service = new ContactService({
    port: new ContactRepo(deps.db),
    files: deps.files,
    captcha,
    ceiling: new UploadCeiling({ db: deps.db, ceilings: deps.uploadCeilings, now: deps.now }),
    limiter,
    mac: (scope, value) => keys.mac(scope, value),
    now: deps.now,
  });
  return {
    controllers: [ContactController],
    providers: [
      { provide: ContactService, useValue: service },
      { provide: MULTIPART_IP_GATE, useValue: ipGate },
    ],
  };
}
