import type { AppOptions } from "../app.module.ts";
import type { Db } from "../db/index.ts";
import { AccountingController } from "./accounting.controller.ts";
import { AccountingRepo } from "./accounting.repo.ts";
import { AccountingService } from "./accounting.service.ts";

/** What INV6 adds to the HTTP app: the accountant export, one CSV per kind and period (FIN-09, DR26). */
export function accountingOptions(deps: { db: Db }): Pick<AppOptions, "controllers" | "providers"> {
  return {
    controllers: [AccountingController],
    providers: [
      {
        provide: AccountingService,
        useValue: new AccountingService({ port: new AccountingRepo(deps.db) }),
      },
    ],
  };
}
