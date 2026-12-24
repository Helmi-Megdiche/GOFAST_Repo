import type { components } from "@fastgo/contract";
import { ORDER_NEXT, type OrderStatus } from "@fastgo/domain";
import { dayNumber } from "../http/day.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { SERVICES } from "../pricing/pricing.service.ts";
import { PROVISIONAL } from "../provisional.ts";

export type OrdersReportOut = components["schemas"]["OrdersReport"];
/** What the database gives: `by_status` and `by_service` hold only the non-zero counts. */
export type ReportCounts = Omit<OrdersReportOut, "from" | "to" | "generated_at">;
export type ReportPeriod = { from: string; to: string };
export type DriversReportOut = components["schemas"]["DriversReport"];
export type DelaysReportOut = components["schemas"]["DelaysReport"];
export type ResultsReportOut = components["schemas"]["ResultsReport"];
export type DriverCounts = Omit<DriversReportOut, "from" | "to" | "generated_at">;
/** What the database gives: `by_service` holds only the offers with an order. */
export type DelayCounts = Omit<DelaysReportOut, "from" | "to" | "generated_at">;
export type ResultCounts = Omit<ResultsReportOut, "from" | "to" | "generated_at">;
/** `at`: nothing after this instant counts. */
export type ReportRead = ReportPeriod & { at: string };

export interface ReportsPort {
  /** `core.orders_report`: the orders created in the period (Tunis days, both included), the first `customers` customers by name. */
  orders(actor: Actor, q: ReportPeriod & { customers: number }): Promise<ReportCounts>;
  /** `core.drivers_report`: the drivers with a mission finished in the period. */
  drivers(actor: Actor, q: ReportRead): Promise<DriverCounts>;
  /** `core.delays_report`: the orders whose promised time falls in the period and has passed. */
  delays(actor: Actor, q: ReportRead): Promise<DelayCounts>;
  /** `core.results_report_missions` and `core.results_report_orders`: the missions of `drivers` and the orders of `delays`, by result. */
  results(actor: Actor, q: ReportRead): Promise<ResultCounts>;
}

// The table of order moves has every state as a key, in the order of the contract's `OrderStatus`.
const STATUSES = Object.keys(ORDER_NEXT) as OrderStatus[];

/** BO-17 (DR32): the guard has checked the role and that both days are dates; this checks the period and lists every state and offer. */
export class ReportsService {
  private readonly port: ReportsPort;
  private readonly now: () => Date;

  constructor(deps: { port: ReportsPort; now?: () => Date }) {
    this.port = deps.port;
    this.now = deps.now ?? (() => new Date());
  }

  /** The same three refusals for every report. */
  private checkPeriod({ from, to }: ReportPeriod): void {
    const first = dayNumber(from);
    if (first === null)
      throw new ApiError("VALIDATION_FAILED", [{ name: "from", reason: "invalid" }]);
    const last = dayNumber(to);
    if (last === null || last < first)
      throw new ApiError("VALIDATION_FAILED", [{ name: "to", reason: "invalid" }]);
    if (last - first + 1 > PROVISIONAL.reportMaxPeriodDays)
      throw new ApiError("VALIDATION_FAILED", [{ name: "to", reason: "tooLong" }]);
  }

  async ordersReport(actor: Actor, { from, to }: ReportPeriod): Promise<OrdersReportOut> {
    this.checkPeriod({ from, to });
    const generatedAt = this.now().toISOString();
    const counts = await this.port.orders(actor, {
      from,
      to,
      customers: PROVISIONAL.reportCustomers,
    });
    return {
      from,
      to,
      generated_at: generatedAt,
      ...counts,
      by_status: STATUSES.map((status) => ({
        status,
        orders: counts.by_status.find((r) => r.status === status)?.orders ?? 0,
      })),
      by_service: SERVICES.map((service) => ({
        service,
        orders: counts.by_service.find((r) => r.service === service)?.orders ?? 0,
      })),
    };
  }

  async driversReport(actor: Actor, { from, to }: ReportPeriod): Promise<DriversReportOut> {
    this.checkPeriod({ from, to });
    const at = this.now().toISOString();
    const counts = await this.port.drivers(actor, { from, to, at });
    return { from, to, generated_at: at, ...counts };
  }

  async delaysReport(actor: Actor, { from, to }: ReportPeriod): Promise<DelaysReportOut> {
    this.checkPeriod({ from, to });
    const at = this.now().toISOString();
    const counts = await this.port.delays(actor, { from, to, at });
    const none = { orders: 0, on_time: 0, late: 0, awaited: 0 };
    return {
      from,
      to,
      generated_at: at,
      ...counts,
      by_service: SERVICES.map(
        (service) => counts.by_service.find((r) => r.service === service) ?? { service, ...none },
      ),
    };
  }

  async resultsReport(actor: Actor, { from, to }: ReportPeriod): Promise<ResultsReportOut> {
    this.checkPeriod({ from, to });
    const at = this.now().toISOString();
    const counts = await this.port.results(actor, { from, to, at });
    return { from, to, generated_at: at, ...counts };
  }
}
