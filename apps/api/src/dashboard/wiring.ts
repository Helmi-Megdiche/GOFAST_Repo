import type { AppOptions } from "../app.module.ts";
import type { Db } from "../db/index.ts";
import { IndicatorsRepo } from "../reports/indicators.repo.ts";
import { DashboardMoneyService } from "./dashboard-money.service.ts";
import { DashboardController } from "./dashboard.controller.ts";
import { DashboardRepo } from "./dashboard.repo.ts";
import { DashboardService } from "./dashboard.service.ts";

/** What GH-26 (26d) adds to the HTTP app: the back-office dashboard. */
export function dashboardOptions(deps: {
  db: Db;
  now?: () => Date;
}): Pick<AppOptions, "controllers" | "providers"> {
  const service = new DashboardService({ port: new DashboardRepo(deps.db), now: deps.now });
  const money = new DashboardMoneyService({
    indicators: new IndicatorsRepo(deps.db),
    now: deps.now,
  });
  return {
    controllers: [DashboardController],
    providers: [
      { provide: DashboardService, useValue: service },
      { provide: DashboardMoneyService, useValue: money },
    ],
  };
}
