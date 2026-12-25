import type { AppOptions } from "../app.module.ts";
import type { Db } from "../db/index.ts";
import { RefundsController } from "./refunds.controller.ts";
import { RefundsRepo } from "./refunds.repo.ts";
import { RefundsService } from "./refunds.service.ts";

/** What INV4 adds to the HTTP app: the traced refund of an issued credit note (R606, R608, DR26), and its read per invoice (ZA1). */
export function refundsOptions(deps: {
  db: Db;
  now?: () => Date;
}): Pick<AppOptions, "controllers" | "providers"> {
  return {
    controllers: [RefundsController],
    providers: [
      {
        provide: RefundsService,
        useValue: new RefundsService({ port: new RefundsRepo(deps.db), now: deps.now }),
      },
    ],
  };
}
