import type { Locale } from "@fastgo/i18n";
import { reportRows, type OrdersReport, type ReportLabels } from "./orders-report";
import { csvFileName, plainRate, tidyCsv } from "./report-csv";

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

export function ordersReportCsv(
  report: OrdersReport,
  locale: Locale,
  rowLabels: ReportLabels,
  labels: ReportCsvLabels,
): string {
  const rows = reportRows(report, locale, rowLabels);
  const h = labels.headers;
  const lines = REPORT_GROUPS.flatMap((group) =>
    (group === "total" ? [rows.total] : rows[group]).map((r) => [
      labels.groups[group],
      r.label,
      String(r.orders),
      plainRate(r.share),
    ]),
  );
  return tidyCsv(report, [h.from, h.to, h.group, h.line, h.orders, h.share], lines);
}

export const reportFileName = (report: Pick<OrdersReport, "from" | "to">): string =>
  csvFileName("commandes", report);
