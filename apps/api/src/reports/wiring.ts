import type { AppOptions } from "../app.module.ts";
import type { Db } from "../db/index.ts";
import { ReportsController } from "./reports.controller.ts";
import { ReportsRepo } from "./reports.repo.ts";
import { ReportsService } from "./reports.service.ts";

/** What BOR9 adds to the HTTP app: the reports of screen A29. */
export function reportsOptions(deps: {
  db: Db;
  now?: () => Date;
}): Pick<AppOptions, "controllers" | "providers"> {
  const service = new ReportsService({ port: new ReportsRepo(deps.db), now: deps.now });
  return {
    controllers: [ReportsController],
    providers: [{ provide: ReportsService, useValue: service }],
  };
}
