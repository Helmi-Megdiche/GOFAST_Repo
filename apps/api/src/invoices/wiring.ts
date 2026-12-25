import type { AppOptions } from "../app.module.ts";
import type { Db } from "../db/index.ts";
import { CreditNotesController } from "./credit-notes.controller.ts";
import { CreditNotesRepo } from "./credit-notes.repo.ts";
import { CreditNotesService } from "./credit-notes.service.ts";
import { InvoiceDraftsController } from "./invoice-drafts.controller.ts";
import { InvoiceDraftsRepo } from "./invoice-drafts.repo.ts";
import { InvoiceDraftsService } from "./invoice-drafts.service.ts";
import { InvoiceDocumentsController } from "./documents.controller.ts";
import { InvoiceDocumentsRepo } from "./documents.repo.ts";
import { InvoiceDocumentsService } from "./documents.service.ts";
import { InvoicesController } from "./invoices.controller.ts";
import { InvoicesRepo } from "./invoices.repo.ts";
import { InvoicesService } from "./invoices.service.ts";
import { CompanyMoneyRepo } from "../merchants/company-money.ts";

/**
 * What INV1, INV2, INV7 (the PDFs) and MER2 (the monthly drafts) add to the HTTP app: the invoices of the customers, read by them and by the finance staff (FIN-01, ESP-05), and the credit
 * notes that correct them, proposed, approved and issued by three people (FIN-04, R803).
 */
export function invoicesOptions(deps: {
  db: Db;
  now?: () => Date;
}): Pick<AppOptions, "controllers" | "providers"> {
  return {
    controllers: [
      InvoicesController,
      InvoiceDocumentsController,
      CreditNotesController,
      InvoiceDraftsController,
    ],
    providers: [
      {
        provide: InvoicesService,
        useValue: new InvoicesService({
          port: new InvoicesRepo(deps.db),
          money: new CompanyMoneyRepo(deps.db),
          now: deps.now,
        }),
      },
      {
        provide: InvoiceDocumentsService,
        useValue: new InvoiceDocumentsService({
          invoices: new InvoicesRepo(deps.db),
          port: new InvoiceDocumentsRepo(deps.db),
          money: new CompanyMoneyRepo(deps.db),
          now: deps.now,
        }),
      },
      {
        provide: InvoiceDraftsService,
        useValue: new InvoiceDraftsService({
          port: new InvoiceDraftsRepo(deps.db),
          now: deps.now,
        }),
      },
      {
        provide: CreditNotesService,
        useValue: new CreditNotesService({ port: new CreditNotesRepo(deps.db), now: deps.now }),
      },
    ],
  };
}
