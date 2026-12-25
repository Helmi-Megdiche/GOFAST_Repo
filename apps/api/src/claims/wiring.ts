import type { AppOptions } from "../app.module.ts";
import { RateLimiter } from "../auth/rate-limit.ts";
import type { Redis } from "../auth/redis.ts";
import type { Db } from "../db/index.ts";
import type { FileReader, FileStore } from "../files/file-store.ts";
import type { VirusScanner } from "../files/scan.ts";
import { UploadCeiling, type UploadCeilings } from "../files/upload-ceiling.ts";
import { PROVISIONAL } from "../provisional.ts";
import { ClaimAttachmentsController } from "./attachments.controller.ts";
import { ClaimAttachmentsService } from "./attachments.service.ts";
import { ClaimsController } from "./claims.controller.ts";
import { ClaimsRepo } from "./claims.repo.ts";
import { ClaimsService } from "./claims.service.ts";
import { StaffClaimsController } from "./staff-claims.controller.ts";
import { StaffClaimsRepo } from "./staff-claims.repo.ts";
import { StaffClaimsService } from "./staff-claims.service.ts";

/** The claims of the HTTP app: the client's (GH-24), the staff's (BO-12) and their files (GH-413). */
export function claimsOptions(deps: {
  db: Db;
  redis: Redis;
  now?: () => Date;
  attachments: { files: FileStore & FileReader; scanner: VirusScanner };
  /** #497: tests may pass smaller ones. */
  uploadCeilings?: UploadCeilings;
}): Pick<AppOptions, "controllers" | "providers"> {
  const claims = new ClaimsRepo(deps.db);
  return {
    controllers: [ClaimsController, StaffClaimsController, ClaimAttachmentsController],
    providers: [
      {
        provide: ClaimAttachmentsService,
        useValue: new ClaimAttachmentsService({
          db: deps.db,
          now: deps.now,
          ceiling: new UploadCeiling({ db: deps.db, ceilings: deps.uploadCeilings, now: deps.now }),
          ...deps.attachments,
        }),
      },
      {
        provide: ClaimsService,
        useValue: new ClaimsService({
          port: claims,
          // Keyed by the person, not the company; a user id is not personal data (RV-18). The number is the setting in force (GH-239).
          createLimit: async (actor, at) =>
            new RateLimiter(deps.redis).slide(
              `rl:claim-create:${actor.userId}`,
              await claims.claimsPerHour(actor),
              PROVISIONAL.claimsWindowMs,
              at.getTime(),
            ),
          now: deps.now,
        }),
      },
      {
        provide: StaffClaimsService,
        useValue: new StaffClaimsService({ port: new StaffClaimsRepo(deps.db), now: deps.now }),
      },
    ],
  };
}
