import type { components } from "@fastgo/contract";
import type { Locale } from "@fastgo/i18n";
import type { ApiClient } from "./api";
import { floorPercent, formatPercent } from "./drivers";
import { zoneName } from "./orders-report";
import { readReport } from "./report";
import { csvFileName, plainRate, tidyCsv } from "./report-csv";

// BO-17 (A29, T31): the delays report. The API sends counts; the lines and their on-time rates are worked out here, once, for the screen and
// the CSV.

export type DelaysReport = components["schemas"]["DelaysReport"];
type Counts = components["schemas"]["DelaysReportCounts"];
type Service = components["schemas"]["DelaysReportService"]["service"];

/** GET /v1/reports/delays. */
export const fetchDelaysReport = (client: ApiClient, from: string, to: string) =>
  readReport<DelaysReport>(() =>
    client.GET("/v1/reports/delays", { params: { query: { from, to } } }),
  );

export type DelaysLabels = {
  total: string;
  noZone: string;
  service: (service: Service) => string;
};

export type DelaysRow = {
  key: string;
  label: string;
  orders: number;
  onTime: number;
  /** Over every order expected, those not delivered yet included. */
  onTimeRate: string | null;
  late: number;
  awaited: number;
};

export function delaysRows(report: DelaysReport, locale: Locale, labels: DelaysLabels) {
  const row = (key: string, label: string, c: Counts): DelaysRow => {
    const percent = floorPercent(c.on_time, c.orders);
    return {
      key,
      label,
      orders: c.orders,
      onTime: c.on_time,
      onTimeRate: percent === null ? null : formatPercent(percent, locale),
      late: c.late,
      awaited: c.awaited,
    };
  };
  return {
    total: row("total", labels.total, report.total),
    service: report.by_service.map((s) => row(s.service, labels.service(s.service), s)),
    zone: report.by_zone.map((z) =>
      row(z.zone_id ?? "none", zoneName(z, locale) ?? labels.noZone, z),
    ),
  };
}

export type DelaysCsvLabels = {
  headers: Record<
    "from" | "to" | "group" | "line" | "orders" | "onTime" | "onTimeRate" | "late" | "awaited",
    string
  >;
  groups: Record<"total" | "service" | "delivery", string>;
};

export function delaysReportCsv(
  report: DelaysReport,
  locale: Locale,
  rowLabels: DelaysLabels,
  { headers: h, groups }: DelaysCsvLabels,
): string {
  const rows = delaysRows(report, locale, rowLabels);
  const line = (group: string, r: DelaysRow) => [
    group,
    r.label,
    String(r.orders),
    String(r.onTime),
    plainRate(r.onTimeRate),
    String(r.late),
    String(r.awaited),
  ];
  return tidyCsv(
    report,
    [h.from, h.to, h.group, h.line, h.orders, h.onTime, h.onTimeRate, h.late, h.awaited],
    [
      line(groups.total, rows.total),
      ...rows.service.map((r) => line(groups.service, r)),
      ...rows.zone.map((r) => line(groups.delivery, r)),
    ],
  );
}

export const delaysReportFileName = (report: Pick<DelaysReport, "from" | "to">): string =>
  csvFileName("delais", report);
