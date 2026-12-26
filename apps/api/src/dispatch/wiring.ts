import type { AppOptions } from "../app.module.ts";
import { Keys } from "../auth/crypto.ts";
import type { Db } from "../db/index.ts";
import { PricingRepo } from "../pricing/pricing.repo.ts";
import { PricingService } from "../pricing/pricing.service.ts";
import { AutoDispatchPauses } from "./auto-dispatch-pause.ts";
import { DispatchReads } from "./dispatch-reads.ts";
import { DispatchController } from "./dispatch.controller.ts";
import { DispatchRepo } from "./dispatch.repo.ts";
import { DispatchService } from "./dispatch.service.ts";
import { DriverProfileService } from "./driver-profile.ts";
import { RecurringRoundsController } from "./recurring-rounds.controller.ts";
import { RecurringRoundsService } from "./recurring-rounds.ts";
import { RoundsController } from "./rounds.controller.ts";
import { RoundsService } from "./rounds.ts";

/** What GH-26 (26a) adds to the HTTP app: the staff moves of dispatch and incidents. */
export function dispatchOptions(deps: {
  db: Db;
  /** For the codes of a delivery assigned by phone (the driver's accept makes them otherwise). */
  authSecret: string;
  now?: () => Date;
}): Pick<AppOptions, "controllers" | "providers"> {
  const keys = new Keys(deps.authSecret);
  // only `inTx` is used (R208, the weight line of a reweigh): the public routes and their limiter are pricingOptions'
  const pricing = new PricingService({
    store: new PricingRepo(deps.db) as never,
    keys,
    limiter: { hit: () => Promise.reject(new Error("no pricing route here")) } as never,
    now: deps.now,
  });
  const service = new DispatchService({
    port: new DispatchRepo(deps.db, keys, pricing),
    now: deps.now,
  });
  return {
    controllers: [DispatchController, RoundsController, RecurringRoundsController],
    providers: [
      { provide: DispatchService, useValue: service },
      { provide: DispatchReads, useValue: new DispatchReads(deps.db, deps.now) },
      { provide: AutoDispatchPauses, useValue: new AutoDispatchPauses(deps.db, deps.now) },
      { provide: RoundsService, useValue: new RoundsService({ db: deps.db, keys, now: deps.now }) },
      {
        provide: RecurringRoundsService,
        useValue: new RecurringRoundsService({ db: deps.db, now: deps.now }),
      },
      { provide: DriverProfileService, useValue: new DriverProfileService(deps.db, deps.now) },
    ],
  };
}
