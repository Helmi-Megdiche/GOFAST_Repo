import type { AppOptions } from "../app.module.ts";
import type { Db } from "../db/index.ts";
import { IndicatorsController } from "./indicators.controller.ts";
import { IndicatorsRepo } from "./indicators.repo.ts";
import { IndicatorsService } from "./indicators.service.ts";
import { ReportsController } from "./reports.controller.ts";
import { ReportsRepo } from "./reports.repo.ts";
import { ReportsService } from "./reports.service.ts";
import { WeeklyControlController } from "./weekly-control.controller.ts";
import { WeeklyControlRepo } from "./weekly-control.repo.ts";
import { WeeklyControlService } from "./weekly-control.service.ts";

/** What BOR9, BOR10 and RB1 add to the HTTP app: the reports of screen A29, the indicators of screen A30 and the weekly control (R706). */
export function reportsOptions(deps: {
  db: Db;
  now?: () => Date;
}): Pick<AppOptions, "controllers" | "providers"> {
  const service = new ReportsService({ port: new ReportsRepo(deps.db), now: deps.now });
  const indicators = new IndicatorsService({ port: new IndicatorsRepo(deps.db), now: deps.now });
  const weekly = new WeeklyControlService({
    port: new WeeklyControlRepo(deps.db),
    now: deps.now,
  });
  return {
    controllers: [ReportsController, IndicatorsController, WeeklyControlController],
    providers: [
      { provide: ReportsService, useValue: service },
      { provide: IndicatorsService, useValue: indicators },
      { provide: WeeklyControlService, useValue: weekly },
    ],
  };
}
