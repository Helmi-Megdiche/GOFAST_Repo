import type { AppOptions } from "../app.module.ts";
import type { Db } from "../db/index.ts";
import { ALERTS_CLOCK, AlertsController } from "./alerts.controller.ts";
import { AlertsRepo } from "./alerts.repo.ts";

/** RA7 (BO-01): the routes of the alerts of staff. */
export function alertsOptions(deps: {
  db: Db;
  now?: () => Date;
}): Pick<AppOptions, "controllers" | "providers"> {
  return {
    controllers: [AlertsController],
    providers: [
      { provide: AlertsRepo, useValue: new AlertsRepo(deps.db) },
      { provide: ALERTS_CLOCK, useValue: deps.now ?? (() => new Date()) },
    ],
  };
}
