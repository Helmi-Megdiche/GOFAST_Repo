import type { AppOptions } from "../app.module.ts";
import type { Db } from "../db/index.ts";
import { AccountingController } from "./accounting.controller.ts";
import { AccountingRepo } from "./accounting.repo.ts";
import { AccountingService } from "./accounting.service.ts";
import { LedgerController } from "./ledger.controller.ts";
import { LedgerRepo } from "./ledger.repo.ts";
import { LedgerService } from "./ledger.service.ts";
import { MonthsController } from "./months.controller.ts";
import { MonthsRepo } from "./months.repo.ts";
import { MonthsService } from "./months.service.ts";

/**
 * What INV6 and XA9 add to the HTTP app: the accountant export, one CSV per kind and period (FIN-09, DR26), and the accounting journals and
 * ledger (GES-05, DR02), and XA10's trial balance and month closing.
 */
export function accountingOptions(deps: {
  db: Db;
  now?: () => Date;
}): Pick<AppOptions, "controllers" | "providers"> {
  return {
    controllers: [AccountingController, LedgerController, MonthsController],
    providers: [
      {
        provide: AccountingService,
        useValue: new AccountingService({ port: new AccountingRepo(deps.db) }),
      },
      { provide: LedgerService, useValue: new LedgerService({ port: new LedgerRepo(deps.db) }) },
      {
        provide: MonthsService,
        useValue: new MonthsService({ port: new MonthsRepo(deps.db), now: deps.now }),
      },
    ],
  };
}
