import type { Actor } from "../http/session.ts";
import {
  accountingCsv,
  exportFileName,
  type AccountingExportKind,
  type CsvRecord,
} from "./accounting-csv.ts";
import { checkPeriod } from "./period.ts";

// INV6 (FIN-09, DR26): the accountant export. The guard has checked the role and the query against the contract (kind, from and to are required,
// the days are dates); `checkPeriod` checks what the contract cannot say: `to` not before `from`, and a period of at most 366 days.

export type ExportQuery = { kind: AccountingExportKind; from: string; to: string };

export interface AccountingPort {
  /** Every record of the kind in the period (days in Africa/Tunis, both included), oldest first, read under the actor (RLS). */
  records(actor: Actor, q: ExportQuery): Promise<CsvRecord[]>;
}

export class AccountingService {
  constructor(private readonly d: { port: AccountingPort }) {}

  async export(actor: Actor, q: ExportQuery): Promise<{ fileName: string; csv: string }> {
    checkPeriod(q.from, q.to);
    const records = await this.d.port.records(actor, q);
    return { fileName: exportFileName(q.kind, q.from, q.to), csv: accountingCsv(q.kind, records) };
  }
}
