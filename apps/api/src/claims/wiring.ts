import type { AppOptions } from "../app.module.ts";
import type { Db } from "../db/index.ts";
import type { FileReader, FileStore } from "../files/file-store.ts";
import type { VirusScanner } from "../files/scan.ts";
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
  now?: () => Date;
  attachments: { files: FileStore & FileReader; scanner: VirusScanner };
}): Pick<AppOptions, "controllers" | "providers"> {
  return {
    controllers: [ClaimsController, StaffClaimsController, ClaimAttachmentsController],
    providers: [
      {
        provide: ClaimAttachmentsService,
        useValue: new ClaimAttachmentsService({ db: deps.db, now: deps.now, ...deps.attachments }),
      },
      {
        provide: ClaimsService,
        useValue: new ClaimsService({ port: new ClaimsRepo(deps.db), now: deps.now }),
      },
      {
        provide: StaffClaimsService,
        useValue: new StaffClaimsService({ port: new StaffClaimsRepo(deps.db), now: deps.now }),
      },
    ],
  };
}
