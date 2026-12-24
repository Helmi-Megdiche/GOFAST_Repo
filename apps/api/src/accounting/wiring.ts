import type { AppOptions } from "../app.module.ts";
import type { Db } from "../db/index.ts";
import { AccountingController } from "./accounting.controller.ts";
import { AccountingRepo } from "./accounting.repo.ts";
import { AccountingService } from "./accounting.service.ts";
import { LedgerController } from "./ledger.controller.ts";
import { LedgerRepo } from "./ledger.repo.ts";
import { LedgerService } from "./ledger.service.ts";

/**
 * What INV6 and XA9 add to the HTTP app: the accountant export, one CSV per kind and period (FIN-09, DR26), and the accounting journals and
 * ledger (GES-05, DR02).
 */
export function accountingOptions(deps: { db: Db }): Pick<AppOptions, "controllers" | "providers"> {
  return {
    controllers: [AccountingController, LedgerController],
    providers: [
      {
        provide: AccountingService,
        useValue: new AccountingService({ port: new AccountingRepo(deps.db) }),
      },
      { provide: LedgerService, useValue: new LedgerService({ port: new LedgerRepo(deps.db) }) },
    ],
  };
}
