import type { components } from "@fastgo/contract";
import type { FailureReason } from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import type { ApiClient } from "./api";
import { floorPercent, formatPercent } from "./drivers";
import { zoneName } from "./orders-report";
import { readReport } from "./report";
import { csvFileName, plainRate, tidyCsv } from "./report-csv";
import { countCell, rateCell, textCell, type ColumnKind, type ReportTables } from "./report-tables";

// BO-17 (A29, T31): the results report (successes and failures). The API sends counts in two units, missions and orders, never mixed; the
// lines and their rates are worked out here, once, for the screen and the CSV.

export type ResultsReport = components["schemas"]["ResultsReport"];
type MissionCounts = components["schemas"]["ResultsReportMissionCounts"];
type OrderCounts = components["schemas"]["ResultsReportOrderCounts"];

/** The reasons of a failed mission in the contract's order: those of R502, then the parcel lost on the road. */
export const RESULT_REASONS = [
  { key: "recipientAbsent", field: "recipient_absent" },
  { key: "phoneUnreachable", field: "phone_unreachable" },
  { key: "recipientRefused", field: "recipient_refused" },
  { key: "addressIncorrect", field: "address_incorrect" },
  { key: "other", field: "other" },
  { key: "lost", field: "lost" },
] as const satisfies readonly { key: FailureReason | "lost"; field: keyof MissionCounts }[];
export type ResultReason = (typeof RESULT_REASONS)[number]["key"];

/** GET /v1/reports/results. */
export const fetchResultsReport = (client: ApiClient, from: string, to: string) =>
  readReport<ResultsReport>(() =>
    client.GET("/v1/reports/results", { params: { query: { from, to } } }),
  );

export type ResultsLabels = {
  total: string;
  noZone: string;
  noName: string;
  reason: (reason: ResultReason) => string;
};

export type MissionRow = {
  key: string;
  label: string;
  /** The API's `has_page`; false on any line that is not a driver's. */
  hasPage: boolean;
  missions: number;
  succeeded: number;
  successRate: string | null;
  failed: number;
  /** One count per reason, in the order of `RESULT_REASONS`. */
  reasons: number[];
};

export type OrderRow = {
  key: string;
  label: string;
  orders: number;
  delivered: number;
  /** Over the orders that ended: an awaited order is not decided yet. */
  deliveredRate: string | null;
  failed: number;
  awaited: number;
};

export type ReasonRow = {
  key: ResultReason;
  label: string;
  failed: number;
  /** Of all the failed missions. */
  share: string | null;
};

export function resultsRows(report: ResultsReport, locale: Locale, labels: ResultsLabels) {
  const rate = (part: number, total: number) => {
    const percent = floorPercent(part, total);
    return percent === null ? null : formatPercent(percent, locale);
  };
  const mission = (key: string, label: string, c: MissionCounts, hasPage = false): MissionRow => ({
    key,
    label,
    hasPage,
    missions: c.missions,
    succeeded: c.succeeded,
    successRate: rate(c.succeeded, c.missions),
    failed: c.failed,
    reasons: RESULT_REASONS.map((r) => c[r.field]),
  });
  const order = (key: string, label: string, c: OrderCounts): OrderRow => ({
    key,
    label,
    orders: c.orders,
    delivered: c.delivered,
    deliveredRate: rate(c.delivered, c.delivered + c.failed),
    failed: c.failed,
    awaited: c.awaited,
  });
  const { total } = report.missions;
  // A period with no mission has no table of reasons, on screen or in the file.
  const reasons: ReasonRow[] =
    total.missions === 0
      ? []
      : RESULT_REASONS.map((r) => ({
          key: r.key,
          label: labels.reason(r.key),
          failed: total[r.field],
          share: rate(total[r.field], total.failed),
        }));
  return {
    total: {
      missions: mission("total", labels.total, total),
      orders: order("total", labels.total, report.orders.total),
    },
    reasons,
    zone: report.missions.by_zone.map((z) =>
      mission(z.zone_id ?? "none", zoneName(z, locale) ?? labels.noZone, z),
    ),
    driver: report.missions.by_driver.map((d) =>
      mission(d.driver_id, d.name ?? labels.noName, d, d.has_page),
    ),
    delivery: report.orders.by_zone.map((z) =>
      order(z.zone_id ?? "none", zoneName(z, locale) ?? labels.noZone, z),
    ),
  };
}

export type ResultsCsvLabels = {
  headers: Record<
    | "from"
    | "to"
    | "group"
    | "line"
    | "missions"
    | "succeeded"
    | "successRate"
    | "failed"
    | "share"
    | "orders"
    | "delivered"
    | "deliveredRate"
    | "orderFailed"
    | "awaited",
    string
  >;
  groups: Record<"total" | "reason" | "zone" | "driver" | "delivery", string>;
};

export function resultsReportCsv(
  report: ResultsReport,
  locale: Locale,
  rowLabels: ResultsLabels,
  { headers: h, groups }: ResultsCsvLabels,
): string {
  const rows = resultsRows(report, locale, rowLabels);
  // The cells of the other unit stay empty.
  const noMissions = Array<string>(4 + RESULT_REASONS.length + 1).fill("");
  const noOrders = Array<string>(5).fill("");
  const missionCells = (r: MissionRow) => [
    String(r.missions),
    String(r.succeeded),
    plainRate(r.successRate),
    String(r.failed),
    ...r.reasons.map(String),
    "",
  ];
  const orderCells = (r: OrderRow) => [
    String(r.orders),
    String(r.delivered),
    plainRate(r.deliveredRate),
    String(r.failed),
    String(r.awaited),
  ];
  const missionLine = (group: string, r: MissionRow) => [
    group,
    r.label,
    ...missionCells(r),
    ...noOrders,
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
      h.failed,
      ...RESULT_REASONS.map((r) => rowLabels.reason(r.key)),
      h.share,
      h.orders,
      h.delivered,
      h.deliveredRate,
      h.orderFailed,
      h.awaited,
    ],
    [
      [
        groups.total,
        rows.total.missions.label,
        ...missionCells(rows.total.missions),
        ...orderCells(rows.total.orders),
      ],
      ...rows.reasons.map((r) => [
        groups.reason,
        r.label,
        "",
        "",
        "",
        String(r.failed),
        ...RESULT_REASONS.map(() => ""),
        plainRate(r.share),
        ...noOrders,
      ]),
      ...rows.zone.map((r) => missionLine(groups.zone, r)),
      ...rows.driver.map((r) => missionLine(groups.driver, r)),
      ...rows.delivery.map((r) => [groups.delivery, r.label, ...noMissions, ...orderCells(r)]),
    ],
  );
}

export type ResultsTableLabels = {
  total: string;
  cards: Record<"reason" | "zone" | "driver" | "delivery", string>;
  columns: Record<
    | "line"
    | "reason"
    | "zone"
    | "driver"
    | "missions"
    | "succeeded"
    | "successRate"
    | "failed"
    | "failedMissions"
    | "share"
    | "orders"
    | "delivered"
    | "deliveredRate"
    | "orderFailed"
    | "awaited",
    string
  >;
};

export function resultsTables(
  report: ResultsReport,
  locale: Locale,
  rowLabels: ResultsLabels,
  { total, cards, columns: c }: ResultsTableLabels,
): ReportTables {
  const rows = resultsRows(report, locale, rowLabels);
  const column = (label: string, kind: ColumnKind) => ({ label, kind });
  const count = (value: number) => countCell(value, locale);
  const missionColumns = [
    column(c.missions, "count"),
    column(c.succeeded, "count"),
    column(c.successRate, "rate"),
    column(c.failed, "count"),
  ];
  const missionCells = (r: MissionRow) => [
    count(r.missions),
    count(r.succeeded),
    rateCell(r.successRate),
    count(r.failed),
  ];
  const orderColumns = [
    column(c.orders, "count"),
    column(c.delivered, "count"),
    column(c.deliveredRate, "rate"),
    column(c.orderFailed, "count"),
    column(c.awaited, "count"),
  ];
  const orderCells = (r: OrderRow) => [
    count(r.orders),
    count(r.delivered),
    rateCell(r.deliveredRate),
    count(r.failed),
    count(r.awaited),
  ];
  const missions = (title: string, first: string, lines: MissionRow[]) => ({
    title,
    columns: [
      column(first, "text"),
      ...missionColumns,
      ...RESULT_REASONS.map((r) => column(rowLabels.reason(r.key), "count")),
    ],
    rows: lines.map((r) => [textCell(r.label), ...missionCells(r), ...r.reasons.map(count)]),
  });
  const tables: ReportTables = [
    // Missions and orders are two units: the totals stand apart from the lines.
    {
      title: total,
      columns: [column(c.line, "text"), ...missionColumns, ...orderColumns],
      rows: [
        [
          textCell(rows.total.missions.label),
          ...missionCells(rows.total.missions),
          ...orderCells(rows.total.orders),
        ],
      ],
    },
    {
      title: cards.reason,
      columns: [
        column(c.reason, "text"),
        column(c.failedMissions, "count"),
        column(c.share, "rate"),
      ],
      rows: rows.reasons.map((r) => [textCell(r.label), count(r.failed), rateCell(r.share)]),
    },
    missions(cards.zone, c.zone, rows.zone),
    missions(cards.driver, c.driver, rows.driver),
    {
      title: cards.delivery,
      columns: [column(c.zone, "text"), ...orderColumns],
      rows: rows.delivery.map((r) => [textCell(r.label), ...orderCells(r)]),
    },
  ];
  return tables.filter((t) => t.rows.length > 0);
}

export const resultsReportFileName = (report: Pick<ResultsReport, "from" | "to">): string =>
  csvFileName("reussite", report);
