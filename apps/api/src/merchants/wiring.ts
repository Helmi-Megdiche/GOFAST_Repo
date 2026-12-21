import type { AppOptions } from "../app.module.ts";
import type { Redis } from "../auth/redis.ts";
import type { Db } from "../db/index.ts";
import { orderServices } from "../orders/wiring.ts";
import { ContractsController } from "./contracts.controller.ts";
import { ContractsRepo } from "./contracts.repo.ts";
import { ContractsService } from "./contracts.service.ts";
import { OrderImportsController } from "./import/imports.controller.ts";
import { OrderImportsRepo } from "./import/imports.repo.ts";
import { OrderImportsService } from "./import/imports.service.ts";

/** What MER1 and MER5 add to the HTTP app: the contracts of the merchants (PRO-01, R104) and the order import (PRO-02). */
export function merchantsOptions(deps: {
  db: Db;
  now?: () => Date;
  /** MER5: the import creates orders like createOrder, so it needs what they need; without it its two routes are not mounted. */
  imports?: { redis: Redis; authSecret: string; newTrackingNumber?: () => string };
}): Pick<AppOptions, "controllers" | "providers"> {
  const imports = deps.imports
    ? (() => {
        const { service, pricing } = orderServices({
          db: deps.db,
          now: deps.now,
          ...deps.imports,
        });
        return new OrderImportsService({
          port: new OrderImportsRepo(deps.db),
          orders: service,
          pricing,
          now: deps.now,
        });
      })()
    : null;
  return {
    controllers: [ContractsController, ...(imports ? [OrderImportsController] : [])],
    providers: [
      {
        provide: ContractsService,
        useValue: new ContractsService({ port: new ContractsRepo(deps.db), now: deps.now }),
      },
      ...(imports ? [{ provide: OrderImportsService, useValue: imports }] : []),
    ],
  };
}
