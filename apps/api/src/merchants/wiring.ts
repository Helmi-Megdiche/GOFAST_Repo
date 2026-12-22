import type { AppOptions } from "../app.module.ts";
import { Keys } from "../auth/crypto.ts";
import { RateLimiter } from "../auth/rate-limit.ts";
import type { Redis } from "../auth/redis.ts";
import type { Db } from "../db/index.ts";
import { orderServices } from "../orders/wiring.ts";
import { PROVISIONAL } from "../provisional.ts";
import { CodPayoutsController } from "./cod-payouts.controller.ts";
import { CodPayoutsRepo } from "./cod-payouts.repo.ts";
import { CodPayoutsService } from "./cod-payouts.service.ts";
import { ContractsController } from "./contracts.controller.ts";
import { ContractsRepo } from "./contracts.repo.ts";
import { ContractsService } from "./contracts.service.ts";
import { CreditController } from "./credit.controller.ts";
import { CreditRepo } from "./credit.repo.ts";
import { CreditService } from "./credit.service.ts";
import { OrderImportsController } from "./import/imports.controller.ts";
import { OrderImportsRepo } from "./import/imports.repo.ts";
import { OrderImportsService } from "./import/imports.service.ts";
import { LabelsController } from "./labels/labels.controller.ts";
import { LabelsRepo } from "./labels/labels.repo.ts";
import { LabelsService } from "./labels/labels.service.ts";

/** What MER1, MER3, MER4, MER5 and MER8 add to the HTTP app: the contracts of the merchants (PRO-01, R104), their outstanding balance (PRO-05, R211), their weekly COD payouts (FIN-08), the order import (PRO-02) and the parcel labels (PRO-06). */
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
        const keys = new Keys(deps.imports!.authSecret);
        const limiter = new RateLimiter(deps.imports!.redis);
        const { limit, windowMs } = PROVISIONAL.orderImportsPerUser;
        return new OrderImportsService({
          port: new OrderImportsRepo(deps.db),
          // Review S2: per merchant user; the key is a keyed hash of the user id (RV-18).
          limit: (actor) =>
            limiter.hit(
              `rl:order-import:${keys.mac("order-import", actor.userId)}`,
              limit,
              windowMs,
            ),
          orders: service,
          pricing,
          now: deps.now,
        });
      })()
    : null;
  return {
    controllers: [
      ContractsController,
      CreditController,
      LabelsController,
      CodPayoutsController,
      ...(imports ? [OrderImportsController] : []),
    ],
    providers: [
      {
        provide: CodPayoutsService,
        useValue: new CodPayoutsService({ port: new CodPayoutsRepo(deps.db), now: deps.now }),
      },
      {
        provide: ContractsService,
        useValue: new ContractsService({ port: new ContractsRepo(deps.db), now: deps.now }),
      },
      {
        provide: CreditService,
        useValue: new CreditService({ port: new CreditRepo(deps.db), now: deps.now }),
      },
      { provide: LabelsService, useValue: new LabelsService({ port: new LabelsRepo(deps.db) }) },
      ...(imports ? [{ provide: OrderImportsService, useValue: imports }] : []),
    ],
  };
}
