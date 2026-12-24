import type { components } from "@fastgo/contract";
import type { Locale } from "@fastgo/i18n";
import type { ApiClient } from "./api";
import { floorPercent, formatPercent } from "./drivers";
import { readReport } from "./report";
import { csvFileName, plainRate, tidyCsv } from "./report-csv";

// BO-17 (A29, T31): the drivers report. The API sends counts; the lines, their rates and the late deliveries are worked out here, once, for
// the screen and the CSV.

export type DriversReport = components["schemas"]["DriversReport"];
type Counts = components["schemas"]["DriversReportCounts"];

/** GET /v1/reports/drivers. */
export const fetchDriversReport = (client: ApiClient, from: string, to: string) =>
  readReport<DriversReport>(() =>
    client.GET("/v1/reports/drivers", { params: { query: { from, to } } }),
  );

export type DriversLabels = { total: string; noName: string };

export type DriversRow = {
  key: string;
  label: string;
  /** The API's `has_page`; false for the total. */
  hasPage: boolean;
  missions: number;
  succeeded: number;
  successRate: string | null;
  /** Successful deliveries of an order with a promised time; `onTime` and `late` share them. */
  timed: number;
  onTime: number;
  onTimeRate: string | null;
  late: number;
  deliveries: number;
  claimed: number;
};

export function driversRows(report: DriversReport, locale: Locale, labels: DriversLabels) {
  const rate = (part: number, total: number) => {
    const percent = floorPercent(part, total);
    return percent === null ? null : formatPercent(percent, locale);
  };
  const row = (key: string, label: string, c: Counts, hasPage = false): DriversRow => ({
    key,
    label,
    hasPage,
    missions: c.missions,
    succeeded: c.succeeded,
    successRate: rate(c.succeeded, c.missions),
    timed: c.deliveries_timed,
    onTime: c.deliveries_on_time,
    onTimeRate: rate(c.deliveries_on_time, c.deliveries_timed),
    late: c.deliveries_timed - c.deliveries_on_time,
    deliveries: c.deliveries,
    claimed: c.deliveries_claimed,
  });
  return {
    total: row("total", labels.total, report.total),
    drivers: report.by_driver.map((d) => row(d.driver_id, d.name ?? labels.noName, d, d.has_page)),
  };
}

export type DriversCsvLabels = {
  headers: Record<
    | "from"
    | "to"
    | "group"
    | "line"
    | "missions"
    | "succeeded"
    | "successRate"
    | "timed"
    | "onTime"
    | "onTimeRate"
    | "late"
    | "deliveries"
    | "claimed",
    string
  >;
  groups: Record<"total" | "driver", string>;
};

export function driversReportCsv(
  report: DriversReport,
  locale: Locale,
  rowLabels: DriversLabels,
  { headers: h, groups }: DriversCsvLabels,
): string {
  const rows = driversRows(report, locale, rowLabels);
  const line = (group: string, r: DriversRow) => [
    group,
    r.label,
    String(r.missions),
    String(r.succeeded),
    plainRate(r.successRate),
    String(r.timed),
    String(r.onTime),
    plainRate(r.onTimeRate),
    String(r.late),
    String(r.deliveries),
    String(r.claimed),
  ];
  return tidyCsv(
    report,
    [
      h.from,
      h.to,
      h.group,
      h.line,
      h.missions,
      h.succeeded,
      h.successRate,
      h.timed,
      h.onTime,
      h.onTimeRate,
      h.late,
      h.deliveries,
      h.claimed,
    ],
    [line(groups.total, rows.total), ...rows.drivers.map((r) => line(groups.driver, r))],
  );
}

export const driversReportFileName = (report: Pick<DriversReport, "from" | "to">): string =>
  csvFileName("livreurs", report);
