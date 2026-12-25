import type { AppOptions } from "../app.module.ts";
import type { Db } from "../db/index.ts";
import { BankController } from "./bank.controller.ts";
import { BankRepo } from "./bank.repo.ts";
import { BankService } from "./bank.service.ts";

/** What FIN-11 adds to the HTTP app: the bank statements of the accountant and their match to payments already entered (DR26). */
export function bankOptions(deps: {
  db: Db;
  now?: () => Date;
}): Pick<AppOptions, "controllers" | "providers"> {
  return {
    controllers: [BankController],
    providers: [
      {
        provide: BankService,
        useValue: new BankService({ port: new BankRepo(deps.db), now: deps.now }),
      },
    ],
  };
}
