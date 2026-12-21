import type { AppOptions } from "../app.module.ts";
import type { Db } from "../db/index.ts";
import { PaymentsController } from "./payments.controller.ts";
import { PaymentsRepo } from "./payments.repo.ts";
import { PaymentsService } from "./payments.service.ts";

/** What INV3 adds to the HTTP app: the offline payments of the accountant against the invoices (FIN-05, R608, DR26). */
export function paymentsOptions(deps: {
  db: Db;
  now?: () => Date;
}): Pick<AppOptions, "controllers" | "providers"> {
  return {
    controllers: [PaymentsController],
    providers: [
      {
        provide: PaymentsService,
        useValue: new PaymentsService({ port: new PaymentsRepo(deps.db), now: deps.now }),
      },
    ],
  };
}
