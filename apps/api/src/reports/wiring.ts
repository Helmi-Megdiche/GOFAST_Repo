import type { AppOptions } from "../app.module.ts";
import type { Db } from "../db/index.ts";
import { IndicatorsController } from "./indicators.controller.ts";
import { IndicatorsRepo } from "./indicators.repo.ts";
import { IndicatorsService } from "./indicators.service.ts";
import { ReportsController } from "./reports.controller.ts";
import { ReportsRepo } from "./reports.repo.ts";
import { ReportsService } from "./reports.service.ts";

/** What BOR9 and BOR10 add to the HTTP app: the reports of screen A29 and the indicators of screen A30. */
export function reportsOptions(deps: {
  db: Db;
  now?: () => Date;
}): Pick<AppOptions, "controllers" | "providers"> {
  const service = new ReportsService({ port: new ReportsRepo(deps.db), now: deps.now });
  const indicators = new IndicatorsService({ port: new IndicatorsRepo(deps.db), now: deps.now });
  return {
    controllers: [ReportsController, IndicatorsController],
    providers: [
      { provide: ReportsService, useValue: service },
      { provide: IndicatorsService, useValue: indicators },
    ],
  };
}
