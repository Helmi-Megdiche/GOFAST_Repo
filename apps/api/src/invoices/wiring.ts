import type { AppOptions } from "../app.module.ts";
import type { Db } from "../db/index.ts";
import { CreditNotesController } from "./credit-notes.controller.ts";
import { CreditNotesRepo } from "./credit-notes.repo.ts";
import { CreditNotesService } from "./credit-notes.service.ts";
import { InvoicesController } from "./invoices.controller.ts";
import { InvoicesRepo } from "./invoices.repo.ts";
import { InvoicesService } from "./invoices.service.ts";

/**
 * What INV1 and INV2 add to the HTTP app: the invoices of the customers, read by them and by the finance staff (FIN-01, ESP-05), and the credit
 * notes that correct them, proposed, approved and issued by three people (FIN-04, R803).
 */
export function invoicesOptions(deps: {
  db: Db;
  now?: () => Date;
}): Pick<AppOptions, "controllers" | "providers"> {
  return {
    controllers: [InvoicesController, CreditNotesController],
    providers: [
      {
        provide: InvoicesService,
        useValue: new InvoicesService({ port: new InvoicesRepo(deps.db) }),
      },
      {
        provide: CreditNotesService,
        useValue: new CreditNotesService({ port: new CreditNotesRepo(deps.db), now: deps.now }),
      },
    ],
  };
}
