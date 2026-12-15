import type { AppOptions } from "../app.module.ts";
import { Keys } from "../auth/crypto.ts";
import { Passwords } from "../auth/password.ts";
import { RateLimiter } from "../auth/rate-limit.ts";
import type { Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import type { Db } from "../db/index.ts";
import { DriverController } from "./driver.controller.ts";
import type { FileReader, FileStore } from "../files/file-store.ts";
import type { VirusScanner } from "../files/scan.ts";
import { DriverService } from "./driver.service.ts";
import { PhotosController } from "./photos.controller.ts";
import { MissionPhotosService } from "./photos.service.ts";
import { StagingController, StagingService } from "./staging.controller.ts";

/**
 * GH-205 DA1: the driver routes. The session store is the auth one (same Redis keys), so a driver session is resolved by the same
 * `RedisSessions`, which binds it to its phone.
 */
export function driverOptions(deps: {
  db: Db;
  redis: Redis;
  authSecret: string;
  passwords?: Passwords;
  now?: () => Date;
  /** GH-230: the failure photo needs the object store and the virus scan; without them the two photo routes are not mounted. */
  photos?: { files: FileStore & FileReader; scanner: VirusScanner };
}): Pick<AppOptions, "controllers" | "providers"> {
  const service = new DriverService({
    db: deps.db,
    redis: deps.redis,
    keys: new Keys(deps.authSecret),
    passwords: deps.passwords ?? new Passwords(),
    sessions: new SessionStore(deps.redis, deps.now ? () => deps.now!().getTime() : undefined),
    limiter: new RateLimiter(deps.redis),
    now: deps.now,
  });
  const photos = deps.photos
    ? new MissionPhotosService({ db: deps.db, ...deps.photos, now: deps.now })
    : null;
  return {
    controllers: [DriverController, StagingController, ...(photos ? [PhotosController] : [])],
    providers: [
      { provide: DriverService, useValue: service },
      { provide: StagingService, useValue: new StagingService(deps.db) },
      ...(photos ? [{ provide: MissionPhotosService, useValue: photos }] : []),
    ],
  };
}
