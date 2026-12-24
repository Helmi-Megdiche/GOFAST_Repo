import type { components } from "@fastgo/contract";
import { CLAIM_CATEGORIES, ORDER_NEXT, type OrderStatus } from "@fastgo/domain";
import { dayNumber } from "../http/day.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { SERVICES } from "../pricing/pricing.service.ts";
import { PROVISIONAL } from "../provisional.ts";
import { renderReport, type ReportPdf } from "./pdf/render.ts";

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
export type CustomersReportOut = components["schemas"]["CustomersReport"];
export type SatisfactionReportOut = components["schemas"]["SatisfactionReport"];
export type CustomerCounts = Omit<CustomersReportOut, "from" | "to" | "generated_at">;
/** What the database gives: `by_tag` and `by_category` hold only the non-zero counts. */
export type SatisfactionCounts = Omit<
  SatisfactionReportOut,
  "from" | "to" | "generated_at" | "period_unit"
>;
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
  /** `core.customers_report`: the customers of `orders`, the same ones named, with their canceled orders, returns and revenue (DR02). */
  customers(actor: Actor, q: ReportPeriod & { customers: number }): Promise<CustomerCounts>;
  /** `core.satisfaction_report`: the ratings given and the claims opened in the period, cut into `unit`. */
  satisfaction(
    actor: Actor,
    q: ReportRead & { unit: SatisfactionReportOut["period_unit"] },
  ): Promise<SatisfactionCounts>;
}

// The table of order moves has every state as a key, in the order of the contract's `OrderStatus`.
const STATUSES = Object.keys(ORDER_NEXT) as OrderStatus[];
// The words a customer can add to a rating, in the order of the contract.
const TAGS = ["fast", "courteous", "careful", "late"] as const;

/** The file names are those of the back office's exports. */
const SLUGS: Record<ReportPdf["report"], string> = {
  orders: "commandes",
  results: "reussite",
  drivers: "livreurs",
  delays: "delais",
  customers: "clients",
  satisfaction: "satisfaction",
};

/** BO-17 (DR32): the guard has checked the role and that both days are dates; this checks the period and lists every state and offer. */
export class ReportsService {
  private readonly port: ReportsPort;
  private readonly now: () => Date;
  private drawing: Promise<unknown> = Promise.resolve();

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

  async customersReport(actor: Actor, { from, to }: ReportPeriod): Promise<CustomersReportOut> {
    this.checkPeriod({ from, to });
    const generatedAt = this.now().toISOString();
    const counts = await this.port.customers(actor, {
      from,
      to,
      customers: PROVISIONAL.reportCustomers,
    });
    return { from, to, generated_at: generatedAt, ...counts };
  }

  async satisfactionReport(
    actor: Actor,
    { from, to }: ReportPeriod,
  ): Promise<SatisfactionReportOut> {
    this.checkPeriod({ from, to });
    const days = dayNumber(to)! - dayNumber(from)! + 1;
    const unit = days <= PROVISIONAL.reportWeeklyMaxDays ? "week" : "month";
    const at = this.now().toISOString();
    const counts = await this.port.satisfaction(actor, { from, to, at, unit });
    return {
      from,
      to,
      generated_at: at,
      period_unit: unit,
      ...counts,
      by_tag: TAGS.map((tag) => ({
        tag,
        ratings: counts.by_tag.find((r) => r.tag === tag)?.ratings ?? 0,
      })),
      by_category: CLAIM_CATEGORIES.map((category) => ({
        category,
        claims: counts.by_category.find((r) => r.category === category)?.claims ?? 0,
      })),
    };
  }

  /** One file is drawn at a time, so several asked at once do not add up their memory. A failure does not stop the next one. */
  private oneAtATime<T>(work: () => Promise<T>): Promise<T> {
    const result = this.drawing.then(work);
    // Only the end is kept, not the file.
    this.drawing = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /** The report on screen as a file: the tables sent are laid out, nothing is read, so the file cannot give another figure (T31). */
  async reportPdf(body: ReportPdf): Promise<{ fileName: string; pdf: Buffer }> {
    this.checkPeriod(body);
    // The contract's format takes a leap second, which is no time here.
    if (Number.isNaN(Date.parse(body.generated_at)))
      throw new ApiError("VALIDATION_FAILED", [{ name: "generated_at", reason: "invalid" }]);
    let cells = 0;
    let characters = 0;
    for (const { columns, rows } of body.tables) {
      if (rows.some((row) => row.length !== columns.length))
        throw new ApiError("VALIDATION_FAILED", [{ name: "tables", reason: "invalid" }]);
      cells += rows.length * columns.length;
      for (const row of rows) for (const cell of row) characters += cell.length;
      // The labels are drawn again on every page: a page holds at least 25 rows of one line.
      const labels = columns.reduce((sum, { label }) => sum + label.length, 0);
      characters += labels * Math.ceil(rows.length / 25);
    }
    if (cells > PROVISIONAL.reportPdfMaxCells || characters > PROVISIONAL.reportPdfMaxCharacters)
      throw new ApiError("VALIDATION_FAILED", [{ name: "tables", reason: "tooLong" }]);
    return {
      fileName: `gofast-rapport-${SLUGS[body.report]}-${body.from}-${body.to}.pdf`,
      pdf: await this.oneAtATime(() => renderReport(body)),
    };
  }
}
