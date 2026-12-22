import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import {
  accountingCsv,
  exportFileName,
  type AccountingExportKind,
  type CsvRecord,
} from "./accounting-csv.ts";

// INV6 (FIN-09, DR26): the accountant export. The guard has checked the role and the query against the contract (kind, from and to are required,
// the days are dates); this service checks what the contract cannot say: `to` not before `from`, and a period of at most 366 days.

/** PROVISIONAL (INV6, team value, the cahier sets none): the longest period of one file, in days, both ends included. */
export const MAX_PERIOD_DAYS = 366;

export type ExportQuery = { kind: AccountingExportKind; from: string; to: string };

export interface AccountingPort {
  /** Every record of the kind in the period (days in Africa/Tunis, both included), oldest first, read under the actor (RLS). */
  records(actor: Actor, q: ExportQuery): Promise<CsvRecord[]>;
}

const DAY = /^(\d{4})-(\d\d)-(\d\d)$/;
export const dayNumber = (day: string): number | null => {
  const m = DAY.exec(day);
  if (!m) return null;
  const at = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  // A day that does not exist (2026-02-30) rolls over: refuse it.
  return new Date(at).toISOString().slice(0, 10) === day ? at / 86_400_000 : null;
};

export class AccountingService {
  constructor(private readonly d: { port: AccountingPort }) {}

  async export(actor: Actor, q: ExportQuery): Promise<{ fileName: string; csv: string }> {
    const from = dayNumber(q.from);
    if (from === null)
      throw new ApiError("VALIDATION_FAILED", [{ name: "from", reason: "invalid" }]);
    const to = dayNumber(q.to);
    if (to === null || to < from)
      throw new ApiError("VALIDATION_FAILED", [{ name: "to", reason: "invalid" }]);
    if (to - from + 1 > MAX_PERIOD_DAYS)
      throw new ApiError("VALIDATION_FAILED", [{ name: "to", reason: "tooLong" }]);
    const records = await this.d.port.records(actor, q);
    return { fileName: exportFileName(q.kind, q.from, q.to), csv: accountingCsv(q.kind, records) };
  }
}
