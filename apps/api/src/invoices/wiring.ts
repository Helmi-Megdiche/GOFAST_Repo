import type { AppOptions } from "../app.module.ts";
import type { Db } from "../db/index.ts";
import { InvoicesController } from "./invoices.controller.ts";
import { InvoicesRepo } from "./invoices.repo.ts";
import { InvoicesService } from "./invoices.service.ts";

/** What INV1 adds to the HTTP app: the invoices of the customers, read by them and by the finance staff (FIN-01, ESP-05). */
export function invoicesOptions(deps: { db: Db }): Pick<AppOptions, "controllers" | "providers"> {
  return {
    controllers: [InvoicesController],
    providers: [
      {
        provide: InvoicesService,
        useValue: new InvoicesService({ port: new InvoicesRepo(deps.db) }),
      },
    ],
  };
}
