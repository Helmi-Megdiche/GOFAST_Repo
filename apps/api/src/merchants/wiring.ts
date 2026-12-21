import type { AppOptions } from "../app.module.ts";
import type { Db } from "../db/index.ts";
import { ContractsController } from "./contracts.controller.ts";
import { ContractsRepo } from "./contracts.repo.ts";
import { ContractsService } from "./contracts.service.ts";

/** What MER1 adds to the HTTP app: the contracts of the merchants (PRO-01, R104). */
export function merchantsOptions(deps: {
  db: Db;
  now?: () => Date;
}): Pick<AppOptions, "controllers" | "providers"> {
  return {
    controllers: [ContractsController],
    providers: [
      {
        provide: ContractsService,
        useValue: new ContractsService({ port: new ContractsRepo(deps.db), now: deps.now }),
      },
    ],
  };
}
