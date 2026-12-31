import { csvFile } from "@fastgo/domain";
import { formatMillimes, type Locale } from "@fastgo/i18n";
import { cashStatusKey, type CashSession, type CashStatusKey, isUnconfirmed } from "./cash";
import { todayTunis } from "./dates";
import { tunisStamp } from "./orders-csv";
import { FILE_PREFIX } from "./file-name";

// ZB5 FIN-06 DR27 DR29: the CSV export of A22, one line per session. The file rules are those of packages/domain `csvFile`.

export const CASH_CSV_COLUMNS = [
  "driver",
  "opened",
  "status",
  "freightMillimes",
  "freight",
  "codMillimes",
  "cod",
  "expectedMillimes",
  "expected",
  "declaredMillimes",
  "declared",
  "countedMillimes",
  "counted",
  "gapMillimes",
  "gap",
  "countedAt",
  "countedBy",
  "countReason",
  "driverAnswer",
  "driverReason",
  "decision",
  "decidedBy",
  "decidedAt",
  "decisionReason",
  "receiptDriver",
  "receiptCashier",
] as const;

export type CashCsvLabels = {
  locale: Locale;
  headers: Record<(typeof CASH_CSV_COLUMNS)[number], string>;
  status: (status: CashStatusKey) => string;
  settledWithoutDriver: string;
  unconfirmed: string;
  agreed: string;
  disagreed: string;
  escalated: string;
  justified: string;
  unjustified: string;
};

const join = (parts: (string | null | undefined)[]) => parts.filter(Boolean).join(" / ");

export function cashToCsv(
  sessions: readonly CashSession[],
  labels: CashCsvLabels,
  now: number,
): string {
  // An amount is two cells: the server's integer (a number cell, which may be negative and needs no formula guard) and the formatted
  // text, a negative one with U+2212 as the screen's mockup prints it, so it is no formula either.
  const amount = (millimes: number | null): [number | string, string] =>
    millimes === null
      ? ["", ""]
      : [millimes, formatMillimes(millimes, labels.locale).replace(/^-/, "\u2212")];
  const receipts = (s: CashSession, party: "driver" | "cashier") =>
    join(s.receipts.filter((r) => r.party === party).map((r) => r.number));

  const rows: (string | number)[][] = [CASH_CSV_COLUMNS.map((c) => labels.headers[c])];
  for (const s of sessions) {
    const { escalation, resolution } = s;
    rows.push([
      s.driver.name,
      tunisStamp(s.opened_at),
      labels.status(cashStatusKey(s, now)),
      ...amount(s.expected.freight_millimes),
      ...amount(s.expected.cod_millimes),
      ...amount(s.expected.total_millimes),
      ...amount(s.declared_millimes),
      ...amount(s.counted_millimes),
      ...amount(s.gap_millimes),
      s.counted_at ? tunisStamp(s.counted_at) : "",
      s.counted_by?.name ?? "",
      s.count_reason ?? "",
      join([
        s.settled_without_driver
          ? isUnconfirmed(s)
            ? labels.unconfirmed
            : labels.settledWithoutDriver
          : undefined,
        s.driver_agreed === null ? undefined : s.driver_agreed ? labels.agreed : labels.disagreed,
      ]),
      s.driver_reason ?? "",
      join([
        escalation ? labels.escalated : undefined,
        resolution ? labels[resolution.decision] : undefined,
      ]),
      join([escalation?.by.name, resolution?.by.name]),
      join([escalation, resolution].map((d) => d && tunisStamp(d.at))),
      join([escalation?.reason, resolution?.reason]),
      receipts(s, "driver"),
      receipts(s, "cashier"),
    ]);
  }
  return csvFile(rows);
}

/** `apex-delivery-caisses-YYYY-MM-DD.csv`, the date being the Tunis one. */
export const cashCsvFileName = (now: Date): string =>
  `${FILE_PREFIX}-caisses-${todayTunis(now)}.csv`;
