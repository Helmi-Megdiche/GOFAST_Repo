import type { Locale } from "@fastgo/i18n";
import {
  reportRows,
  type CustomerKind,
  type OrdersReport,
  type ReportLabels,
  type ReportRow,
} from "./orders-report";
import { csvFileName, plainRate, tidyCsv } from "./report-csv";
import { countCell, rateCell, textCell, type ColumnKind, type ReportTables } from "./report-tables";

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

export type OrdersTableLabels = {
  cards: Record<"status" | "service" | "zone" | "customer", string>;
  columns: Record<
    "status" | "service" | "zone" | "customer" | "orders" | "share" | "pickups" | "deliveries",
    string
  >;
  kindColumn: string;
  kind: (kind: CustomerKind) => string;
};

/** The tables of the screen; the total ends the one by state. */
export function ordersTables(
  report: OrdersReport,
  locale: Locale,
  rowLabels: ReportLabels,
  { cards, columns: c, kindColumn, kind }: OrdersTableLabels,
): ReportTables {
  const rows = reportRows(report, locale, rowLabels);
  const column = (label: string, columnKind: ColumnKind) => ({ label, kind: columnKind });
  const figures = (r: ReportRow) => [countCell(r.orders, locale), rateCell(r.share)];
  const figureColumns = (label: string) => [column(label, "count"), column(c.share, "rate")];
  const list = (title: string, first: string, lines: ReportRow[]) => ({
    title,
    columns: [column(first, "text"), ...figureColumns(c.orders)],
    rows: lines.map((r) => [textCell(r.label), ...figures(r)]),
  });
  const tables: ReportTables = [
    list(cards.status, c.status, [...(report.total === 0 ? [] : rows.status), rows.total]),
  ];
  // An empty period shows the total alone.
  if (report.total === 0) return tables;
  return [
    ...tables,
    list(cards.service, c.service, rows.service),
    {
      title: cards.zone,
      columns: [
        column(c.zone, "text"),
        ...figureColumns(c.pickups),
        ...figureColumns(c.deliveries),
      ],
      rows: rows.pickup.map((r, i) => [
        textCell(r.label),
        ...figures(r),
        ...figures(rows.delivery[i]!),
      ]),
    },
    {
      title: cards.customer,
      columns: [column(c.customer, "text"), column(kindColumn, "text"), ...figureColumns(c.orders)],
      rows: rows.customer.map((r) => [
        textCell(r.label),
        textCell(r.kind ? kind(r.kind) : ""),
        ...figures(r),
      ]),
    },
  ].filter((t) => t.rows.length > 0);
}

export const reportFileName = (report: Pick<OrdersReport, "from" | "to">): string =>
  csvFileName("commandes", report);
