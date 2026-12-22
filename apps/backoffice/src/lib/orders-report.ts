import type { components } from "@fastgo/contract";
import type { Locale } from "@fastgo/i18n";
import { failureOf, type Failure } from "./answers";
import type { ApiClient } from "./api";
import type { PeriodFault } from "./period";

// BO-17 (A29, T31): the orders report. The API sends counts; the lines and their shares are worked out here, once, for the screen and the CSV.

export type OrdersReport = components["schemas"]["OrdersReport"];
export type OrdersReportAnswer =
  { status: "ok"; report: OrdersReport } | { status: "period"; fault: PeriodFault } | Failure;

type ErrorBody = { error?: { fields?: { name?: string; reason?: string }[] } };

/** GET /v1/reports/orders. */
export async function fetchOrdersReport(
  client: ApiClient,
  from: string,
  to: string,
): Promise<OrdersReportAnswer> {
  try {
    const { data, error, response } = await client.GET("/v1/reports/orders", {
      params: { query: { from, to } },
    });
    if (response.ok && data) return { status: "ok", report: data };
    if (response.status === 400) {
      const refused = (error as ErrorBody | undefined)?.error?.fields?.[0];
      if (refused?.name === "from" || refused?.name === "to") {
        const onTo = refused.name === "to";
        const problem =
          onTo && refused.reason === "tooLong"
            ? "tooLong"
            : onTo && refused.reason === "invalid"
              ? "order"
              : "badDate";
        return { status: "period", fault: { field: refused.name, problem } };
      }
    }
    return { status: failureOf(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

type Status = OrdersReport["by_status"][number]["status"];
type Service = OrdersReport["by_service"][number]["service"];
type Zone = OrdersReport["by_zone"][number];
export type CustomerKind = OrdersReport["by_customer"][number]["kind"];

export type ReportLabels = {
  total: string;
  status: (status: Status) => string;
  service: (service: Service) => string;
  /** A line with no zone recorded. */
  noZone: string;
  /** A customer with no name: a closed account, or one opened without a name. */
  noName: string;
  others: (customers: number) => string;
};

export type ReportRow = { key: string; label: string; orders: number; share: string | null };
export type CustomerRow = ReportRow & { kind: CustomerKind | null };

// Arabic keeps Latin digits, as the rest of the app does.
export const NUMBER_LOCALE: Record<Locale, string> = {
  fr: "fr-TN",
  en: "en-GB",
  ar: "ar-TN-u-nu-latn",
};

/** A count as the screen writes it (grouped). */
export const formatCount = (count: number, locale: Locale): string =>
  new Intl.NumberFormat(NUMBER_LOCALE[locale]).format(count);

/** A part of the total as a percentage with one decimal. Null when there is no total. */
export function shareOf(count: number, total: number, locale: Locale): string | null {
  if (total <= 0) return null;
  return new Intl.NumberFormat(NUMBER_LOCALE[locale], {
    style: "percent",
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  }).format(count / total);
}

const zoneName = (zone: Zone, locale: Locale): string | null =>
  (locale === "ar" ? zone.name_ar : locale === "en" ? zone.name_en : null) ?? zone.name;

export type ReportRows = {
  total: ReportRow;
  status: ReportRow[];
  service: ReportRow[];
  pickup: ReportRow[];
  delivery: ReportRow[];
  customer: CustomerRow[];
};

export function reportRows(report: OrdersReport, locale: Locale, labels: ReportLabels): ReportRows {
  const row = (key: string, label: string, orders: number): ReportRow => ({
    key,
    label,
    orders,
    share: shareOf(orders, report.total, locale),
  });
  const zones = (side: "pickup_orders" | "delivery_orders") =>
    report.by_zone.map((z) =>
      row(z.zone_id ?? "none", zoneName(z, locale) ?? labels.noZone, z[side]),
    );
  const customer: CustomerRow[] = report.by_customer.map((c) => ({
    ...row(c.customer_id, c.name ?? labels.noName, c.orders),
    kind: c.kind,
  }));
  const others = report.other_customers;
  if (others.customers > 0)
    customer.push({
      ...row("others", labels.others(others.customers), others.orders),
      kind: null,
    });
  return {
    total: row("total", labels.total, report.total),
    status: report.by_status.map((s) => row(s.status, labels.status(s.status), s.orders)),
    service: report.by_service.map((s) => row(s.service, labels.service(s.service), s.orders)),
    pickup: zones("pickup_orders"),
    delivery: zones("delivery_orders"),
    customer,
  };
}
