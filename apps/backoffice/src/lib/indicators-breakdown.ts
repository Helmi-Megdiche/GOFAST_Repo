import type { components } from "@fastgo/contract";
import type { Locale } from "@fastgo/i18n";
import { failureOf, type Failure } from "./answers";
import type { ApiClient } from "./api";
import { floorPercent, formatPercent } from "./drivers";
import { zoneName } from "./orders-report";

// GES-08, DR02 (A30): a month by delivery zone and by offer. The API sends counts and amounts; only the names and the rates are worked out here.
// The total is the API's own: nothing is summed here.

export type IndicatorsBreakdown = components["schemas"]["IndicatorsBreakdown"];
type Figures = components["schemas"]["IndicatorFigures"];
type Service = components["schemas"]["IndicatorService"]["service"];

export type BreakdownAnswer = { status: "ok"; breakdown: IndicatorsBreakdown } | Failure;

/** GET /v1/indicators/breakdown. */
export async function fetchBreakdown(client: ApiClient, month: string): Promise<BreakdownAnswer> {
  try {
    const { data, response } = await client.GET("/v1/indicators/breakdown", {
      params: { query: { month } },
    });
    if (response.ok && data) return { status: "ok", breakdown: data };
    return { status: failureOf(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

export type BreakdownLabels = { noZone: string; service: (service: Service) => string };

/** A rate and the two counts it comes from. */
export type Rate = { part: number; total: number; percent: string };

export type BreakdownFigures = {
  ordersCreated: number;
  ordersDelivered: number;
  revenue: number;
  /** As `deliveredRate` of the results report: over the orders that ended. Null over 0. */
  delivery: Rate | null;
  /** As `onTimeRate` of the delays report: over every order expected. Null over 0. */
  onTime: Rate | null;
};

export type BreakdownRow = BreakdownFigures & { key: string; label: string };

export function breakdownRows(
  breakdown: IndicatorsBreakdown,
  locale: Locale,
  labels: BreakdownLabels,
) {
  const rate = (part: number, total: number): Rate | null => {
    const percent = floorPercent(part, total);
    return percent === null ? null : { part, total, percent: formatPercent(percent, locale) };
  };
  const figures = (f: Figures): BreakdownFigures => {
    const { on_time, late, failed, awaited } = f.outcomes;
    return {
      ordersCreated: f.orders_created,
      ordersDelivered: f.orders_delivered,
      revenue: f.revenue_millimes,
      delivery: rate(on_time + late, on_time + late + failed),
      onTime: rate(on_time, on_time + late + awaited),
    };
  };
  const unassigned = breakdown.unassigned_credit_notes_millimes;
  return {
    total: figures(breakdown.total),
    /** The credit notes no line can hold, as the amount to take off; null when there is none. */
    unassigned: unassigned > 0 ? -unassigned : null,
    zone: breakdown.by_zone.map((z): BreakdownRow => ({
      key: z.zone_id ?? "none",
      label: zoneName(z, locale) ?? labels.noZone,
      ...figures(z),
    })),
    service: breakdown.by_service.map((s): BreakdownRow => ({
      key: s.service,
      label: labels.service(s.service),
      ...figures(s),
    })),
  };
}
