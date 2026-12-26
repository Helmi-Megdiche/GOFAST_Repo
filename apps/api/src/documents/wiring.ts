import type { AppOptions } from "../app.module.ts";
import type { Db } from "../db/index.ts";
import { DriverApplicationsService } from "../driver-applications/driver-applications.service.ts";
import type { FileReader, FileStore } from "../files/file-store.ts";
import type { VirusScanner } from "../files/scan.ts";
import { InvoiceDocumentsService } from "../invoices/documents.service.ts";
import { CodPayoutsService } from "../merchants/cod-payouts.service.ts";
import { DocumentsController } from "./documents.controller.ts";
import { DocumentsRepo } from "./documents.repo.ts";
import { DocumentsService } from "./documents.service.ts";

/**
 * GES-02: the documents library. It opens the invoices, the COD statements and the papers of a driver application through their own
 * services, so it is built beside the invoice, the merchant and the driver application modules.
 */
export function documentsOptions(deps: {
  db: Db;
  files: FileStore & FileReader;
  scanner: VirusScanner;
  now?: () => Date;
}): Pick<AppOptions, "controllers" | "providers"> {
  return {
    controllers: [DocumentsController],
    providers: [
      {
        provide: DocumentsService,
        useFactory: (
          invoices: InvoiceDocumentsService,
          applications: DriverApplicationsService,
          payouts: CodPayoutsService,
        ) =>
          new DocumentsService({
            repo: new DocumentsRepo(deps.db),
            files: deps.files,
            scanner: deps.scanner,
            invoices,
            applications,
            payouts,
            now: deps.now,
          }),
        inject: [InvoiceDocumentsService, DriverApplicationsService, CodPayoutsService],
      },
    ],
  };
}
