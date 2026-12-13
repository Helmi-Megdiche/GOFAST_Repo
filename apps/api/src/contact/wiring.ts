import type { AppOptions } from "../app.module.ts";
import { Keys } from "../auth/crypto.ts";
import { RateLimiter } from "../auth/rate-limit.ts";
import type { Redis } from "../auth/redis.ts";
import type { Db } from "../db/index.ts";
import type { FileStore } from "../files/file-store.ts";
import { PROVISIONAL } from "../provisional.ts";
import { AltchaCaptcha, type CaptchaVerifier, RedisUsedAnswers } from "./captcha.ts";
import { ContactController } from "./contact.controller.ts";
import { ContactRepo } from "./contact.repo.ts";
import { ContactService } from "./contact.service.ts";

/** What GH-27 adds to the HTTP app: the contact form (FE-06) and its captcha. */
export function contactOptions(deps: {
  db: Db;
  redis: Redis;
  authSecret: string;
  altchaHmacKey: string;
  files: FileStore;
  /** Tests may pass their own (a smaller `maxNumber`). */
  captcha?: CaptchaVerifier;
  now?: () => Date;
}): Pick<AppOptions, "controllers" | "providers"> {
  const keys = new Keys(deps.authSecret);
  const captcha =
    deps.captcha ??
    new AltchaCaptcha({
      hmacKey: deps.altchaHmacKey,
      ttlMs: PROVISIONAL.captchaTtlMinutes * 60_000,
      maxNumber: PROVISIONAL.captchaMaxNumber,
      used: new RedisUsedAnswers(deps.redis),
    });
  const service = new ContactService({
    port: new ContactRepo(deps.db),
    files: deps.files,
    captcha,
    limiter: new RateLimiter(deps.redis),
    mac: (scope, value) => keys.mac(scope, value),
    now: deps.now,
  });
  return {
    controllers: [ContactController],
    providers: [{ provide: ContactService, useValue: service }],
  };
}
