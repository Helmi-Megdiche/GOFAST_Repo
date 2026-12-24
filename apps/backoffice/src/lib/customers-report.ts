import type { components } from "@fastgo/contract";
import { formatMillimes, type Locale } from "@fastgo/i18n";
import type { ApiClient } from "./api";
import { floorPercent, formatPercent } from "./drivers";
import type { CustomerKind } from "./orders-report";
import { readReport } from "./report";
import { csvFileName, plainRate, tidyCsv } from "./report-csv";
import {
  countCell,
  moneyCell,
  rateCell,
  textCell,
  type ColumnKind,
  type ReportTables,
} from "./report-tables";

// BO-17 (A29, T31): the customers report. The API sends counts and amounts; the lines and their return rates are worked out here, once, for
// the screen and the files.

export type CustomersReport = components["schemas"]["CustomersReport"];
type Counts = components["schemas"]["CustomersReportCounts"];

/** GET /v1/reports/customers. */
export const fetchCustomersReport = (client: ApiClient, from: string, to: string) =>
  readReport<CustomersReport>(() =>
    client.GET("/v1/reports/customers", { params: { query: { from, to } } }),
  );

export type CustomersLabels = {
  total: string;
  noName: string;
  others: (customers: number) => string;
  kind: (kind: CustomerKind) => string;
};

export type CustomersRow = {
  key: string;
  label: string;
  /** Null for the total and the other customers. */
  kind: CustomerKind | null;
  /** A customer with a name has a page (screen A11). */
  named: boolean;
  /** Customers of the line: counted on the total only. */
  customers: number | null;
  orders: number;
  canceled: number;
  returned: number;
  /** Of the orders, rounded down. */
  returnRate: string | null;
  /** Null for the roles that do not read financial figures (DR02). */
  revenue: number | null;
};

export function customersRows(report: CustomersReport, locale: Locale, labels: CustomersLabels) {
  type Figures = Pick<Counts, "orders" | "canceled" | "returned" | "revenue_millimes">;
  const row = (
    key: string,
    label: string,
    c: Figures,
    more: Partial<CustomersRow> = {},
  ): CustomersRow => {
    const percent = floorPercent(c.returned, c.orders);
    return {
      key,
      label,
      kind: null,
      named: false,
      customers: null,
      orders: c.orders,
      canceled: c.canceled,
      returned: c.returned,
      returnRate: percent === null ? null : formatPercent(percent, locale),
      revenue: c.revenue_millimes,
      ...more,
    };
  };
  const customers = report.by_customer.map((c) =>
    row(c.customer_id, c.name ?? labels.noName, c, { kind: c.kind, named: c.name !== null }),
  );
  const others = report.other_customers;
  if (others.customers > 0)
    // Their number is in the label, so the customers column stays that of the total.
    customers.push(row("others", labels.others(others.customers), others));
  return {
    total: row("total", labels.total, report.total, { customers: report.total.customers }),
    customers,
  };
}

export type CustomersCsvLabels = {
  headers: Record<
    | "from"
    | "to"
    | "group"
    | "line"
    | "kind"
    | "customers"
    | "orders"
    | "canceled"
    | "returned"
    | "returnRate"
    | "revenueMillimes"
    | "revenue",
    string
  >;
  groups: Record<"total" | "customer", string>;
};

export function customersReportCsv(
  report: CustomersReport,
  locale: Locale,
  rowLabels: CustomersLabels,
  { headers: h, groups }: CustomersCsvLabels,
): string {
  const rows = customersRows(report, locale, rowLabels);
  // No revenue column at all for the roles without DR02.
  const money = report.total.revenue_millimes !== null;
  const line = (group: string, r: CustomersRow) => [
    group,
    r.label,
    r.kind ? rowLabels.kind(r.kind) : "",
    r.customers === null ? "" : String(r.customers),
    String(r.orders),
    String(r.canceled),
    String(r.returned),
    plainRate(r.returnRate),
    ...(money && r.revenue !== null ? [String(r.revenue), formatMillimes(r.revenue, locale)] : []),
  ];
  return tidyCsv(
    report,
    [
      h.from,
      h.to,
      h.group,
      h.line,
      h.kind,
      h.customers,
      h.orders,
      h.canceled,
      h.returned,
      h.returnRate,
      ...(money ? [h.revenueMillimes, h.revenue] : []),
    ],
    [line(groups.total, rows.total), ...rows.customers.map((r) => line(groups.customer, r))],
  );
}

export type CustomersTableLabels = {
  total: string;
  byCustomer: string;
  columns: Record<
    | "line"
    | "customer"
    | "kind"
    | "customers"
    | "orders"
    | "canceled"
    | "returned"
    | "returnRate"
    | "revenue",
    string
  >;
};

export function customersTables(
  report: CustomersReport,
  locale: Locale,
  rowLabels: CustomersLabels,
  { total, byCustomer, columns: c }: CustomersTableLabels,
): ReportTables {
  const rows = customersRows(report, locale, rowLabels);
  const money = report.total.revenue_millimes !== null;
  const column = (label: string, kind: ColumnKind) => ({ label, kind });
  const figureColumns = [
    column(c.orders, "count"),
    column(c.canceled, "count"),
    column(c.returned, "count"),
    column(c.returnRate, "rate"),
    ...(money ? [column(c.revenue, "money")] : []),
  ];
  const figures = (r: CustomersRow) => [
    countCell(r.orders, locale),
    countCell(r.canceled, locale),
    countCell(r.returned, locale),
    rateCell(r.returnRate),
    ...(money && r.revenue !== null ? [moneyCell(r.revenue, locale)] : []),
  ];
  return [
    {
      title: total,
      columns: [column(c.line, "text"), column(c.customers, "count"), ...figureColumns],
      rows: [
        [
          textCell(rows.total.label),
          countCell(rows.total.customers, locale),
          ...figures(rows.total),
        ],
      ],
    },
    ...(rows.customers.length === 0
      ? []
      : [
          {
            title: byCustomer,
            columns: [column(c.customer, "text"), column(c.kind, "text"), ...figureColumns],
            rows: rows.customers.map((r) => [
              textCell(r.label),
              textCell(r.kind ? rowLabels.kind(r.kind) : ""),
              ...figures(r),
            ]),
          },
        ]),
  ];
}

export const customersReportFileName = (report: Pick<CustomersReport, "from" | "to">): string =>
  csvFileName("clients", report);
