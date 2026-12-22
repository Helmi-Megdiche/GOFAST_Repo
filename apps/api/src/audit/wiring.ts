import type { AppOptions } from "../app.module.ts";
import type { Db } from "../db/index.ts";
import { AuditController } from "./audit.controller.ts";
import { AuditRepo } from "./audit.repo.ts";
import { AuditService } from "./audit.service.ts";

/** ADM1 (R805, DR35): the reading routes of the audit log and of its check. */
export function auditOptions(deps: { db: Db }): Pick<AppOptions, "controllers" | "providers"> {
  return {
    controllers: [AuditController],
    providers: [
      { provide: AuditService, useValue: new AuditService({ port: new AuditRepo(deps.db) }) },
    ],
  };
}
