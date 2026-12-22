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

export interface ReportsPort {
  /** `core.orders_report`: the orders created in the period (Tunis days, both included), the first `customers` customers by name. */
  read(actor: Actor, q: ReportPeriod & { customers: number }): Promise<ReportCounts>;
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

  async ordersReport(actor: Actor, { from, to }: ReportPeriod): Promise<OrdersReportOut> {
    const first = dayNumber(from);
    if (first === null)
      throw new ApiError("VALIDATION_FAILED", [{ name: "from", reason: "invalid" }]);
    const last = dayNumber(to);
    if (last === null || last < first)
      throw new ApiError("VALIDATION_FAILED", [{ name: "to", reason: "invalid" }]);
    if (last - first + 1 > PROVISIONAL.reportMaxPeriodDays)
      throw new ApiError("VALIDATION_FAILED", [{ name: "to", reason: "tooLong" }]);

    const generatedAt = this.now().toISOString();
    const counts = await this.port.read(actor, {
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
}
