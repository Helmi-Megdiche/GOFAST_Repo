import type { AppOptions } from "../app.module.ts";
import type { Db } from "../db/index.ts";
import type { FileReader, FileStore } from "../files/file-store.ts";
import type { VirusScanner } from "../files/scan.ts";
import { PaymentProofsController } from "./proofs.controller.ts";
import { PaymentProofsService } from "./proofs.service.ts";
import { PaymentsController } from "./payments.controller.ts";
import { PaymentsRepo } from "./payments.repo.ts";
import { PaymentsService } from "./payments.service.ts";

/** What INV3 adds to the HTTP app: the offline payments of the accountant against the invoices (FIN-05, R608, DR26), and (INV5) their proofs. */
export function paymentsOptions(deps: {
  db: Db;
  now?: () => Date;
  /** INV5: the proof of a payment needs the object store and the virus scan; without them its two routes are not mounted. */
  proofs?: { files: FileStore & FileReader; scanner: VirusScanner };
}): Pick<AppOptions, "controllers" | "providers"> {
  const proofs = deps.proofs
    ? new PaymentProofsService({ db: deps.db, ...deps.proofs, now: deps.now })
    : null;
  return {
    controllers: [PaymentsController, ...(proofs ? [PaymentProofsController] : [])],
    providers: [
      {
        provide: PaymentsService,
        useValue: new PaymentsService({ port: new PaymentsRepo(deps.db), now: deps.now }),
      },
      ...(proofs ? [{ provide: PaymentProofsService, useValue: proofs }] : []),
    ],
  };
}
