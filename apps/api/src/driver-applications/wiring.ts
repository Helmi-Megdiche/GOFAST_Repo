import type { AppOptions } from "../app.module.ts";
import { Keys } from "../auth/crypto.ts";
import { RateLimiter } from "../auth/rate-limit.ts";
import type { Redis } from "../auth/redis.ts";
import type { CaptchaVerifier } from "../contact/captcha.ts";
import { captchaVerifier } from "../contact/wiring.ts";
import type { Db } from "../db/index.ts";
import type { FileReader, FileStore } from "../files/file-store.ts";
import type { VirusScanner } from "../files/scan.ts";
import { UploadCeiling, type UploadCeilings } from "../files/upload-ceiling.ts";
import { DriverApplicationsController } from "./driver-applications.controller.ts";
import { DriverApplicationsService } from "./driver-applications.service.ts";

/**
 * BO-11, FE-05 (#62): the driver applications. The multipart per-IP gate of the upload route is the contact module's (one provider for
 * the app), so this module is always built beside it.
 */
export function driverApplicationsOptions(deps: {
  db: Db;
  redis: Redis;
  authSecret: string;
  altchaHmacKey: string;
  files: FileStore & FileReader;
  scanner: VirusScanner;
  /** Tests may pass their own (a smaller `maxNumber`). */
  captcha?: CaptchaVerifier;
  now?: () => Date;
  /** #497: tests may pass smaller ones. */
  uploadCeilings?: UploadCeilings;
}): Pick<AppOptions, "controllers" | "providers"> {
  const keys = new Keys(deps.authSecret);
  return {
    controllers: [DriverApplicationsController],
    providers: [
      {
        provide: DriverApplicationsService,
        useValue: new DriverApplicationsService({
          db: deps.db,
          files: deps.files,
          scanner: deps.scanner,
          captcha: deps.captcha ?? captchaVerifier(deps),
          ceiling: new UploadCeiling({ db: deps.db, ceilings: deps.uploadCeilings, now: deps.now }),
          limiter: new RateLimiter(deps.redis),
          mac: (scope, value) => keys.mac(scope, value),
          now: deps.now,
        }),
      },
    ],
  };
}
