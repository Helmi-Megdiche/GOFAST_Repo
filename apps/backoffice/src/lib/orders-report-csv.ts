import type { Locale } from "@fastgo/i18n";
import { BOM, csvCell } from "./orders-csv";
import { reportRows, type OrdersReport, type ReportLabels } from "./orders-report";

// BO-17 T31: the CSV of A29, built from the report on screen (never a new call), with the lines of `reportRows`. One tidy row per line.

export const REPORT_GROUPS = [
  "total",
  "status",
  "service",
  "pickup",
  "delivery",
  "customer",
] as const;
export type ReportGroup = (typeof REPORT_GROUPS)[number];

export type ReportCsvLabels = {
  headers: Record<"from" | "to" | "group" | "line" | "orders" | "share", string>;
  groups: Record<ReportGroup, string>;
};

/** The invisible direction marks of an Arabic percentage: a spreadsheet would read the cell as text. */
const DIRECTION_MARKS = /[\u061C\u200E\u200F]/g;

export function ordersReportCsv(
  report: OrdersReport,
  locale: Locale,
  rowLabels: ReportLabels,
  labels: ReportCsvLabels,
): string {
  const rows = reportRows(report, locale, rowLabels);
  const h = labels.headers;
  const lines: string[][] = [[h.from, h.to, h.group, h.line, h.orders, h.share]];
  for (const group of REPORT_GROUPS) {
    for (const r of group === "total" ? [rows.total] : rows[group])
      lines.push([
        report.from,
        report.to,
        labels.groups[group],
        r.label,
        String(r.orders),
        (r.share ?? "").replace(DIRECTION_MARKS, ""),
      ]);
  }
  return BOM + lines.map((l) => l.map(csvCell).join(",")).join("\r\n");
}

export const reportFileName = (report: Pick<OrdersReport, "from" | "to">): string =>
  `gofast-rapport-commandes-${report.from}-${report.to}.csv`;
