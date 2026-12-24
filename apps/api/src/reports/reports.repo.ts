import { sql, type SQL } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import type {
  CustomerCounts,
  DelayCounts,
  DriverCounts,
  ReportCounts,
  ReportPeriod,
  ReportRead,
  ReportsPort,
  ResultCounts,
  SatisfactionCounts,
  SatisfactionReportOut,
} from "./reports.service.ts";

/** The pg error code, wrapped by the driver in `cause`. */
export const pgCode = (error: unknown): string | undefined => {
  const e = error as { code?: string; cause?: { code?: string } };
  return e.cause?.code ?? e.code;
};

/** BO-17: one call of a report definer (0096, 0139, 0144, 0150), which checks the role itself (42501 = 403). */
export class ReportsRepo implements ReportsPort {
  constructor(private readonly db: Db) {}

  orders(actor: Actor, q: ReportPeriod & { customers: number }): Promise<ReportCounts> {
    return this.call(
      actor,
      sql`select core.orders_report(${q.from}::date, ${q.to}::date, ${q.customers}::int) as body`,
    );
  }

  drivers(actor: Actor, q: ReportRead): Promise<DriverCounts> {
    return this.call(
      actor,
      sql`select core.drivers_report(${q.from}::date, ${q.to}::date, ${q.at}::timestamptz) as body`,
    );
  }

  delays(actor: Actor, q: ReportRead): Promise<DelayCounts> {
    return this.call(
      actor,
      sql`select core.delays_report(${q.from}::date, ${q.to}::date, ${q.at}::timestamptz) as body`,
    );
  }

  /** Two reads side by side, bounded by the same instant: a year takes seconds in each. */
  async results(actor: Actor, q: ReportRead): Promise<ResultCounts> {
    const args = sql`${q.from}::date, ${q.to}::date, ${q.at}::timestamptz`;
    const [missions, orders] = await Promise.all([
      this.call<ResultCounts["missions"]>(
        actor,
        sql`select core.results_report_missions(${args}) as body`,
      ),
      this.call<ResultCounts["orders"]>(
        actor,
        sql`select core.results_report_orders(${args}) as body`,
      ),
    ]);
    return { missions, orders };
  }

  customers(actor: Actor, q: ReportPeriod & { customers: number }): Promise<CustomerCounts> {
    return this.call(
      actor,
      sql`select core.customers_report(${q.from}::date, ${q.to}::date, ${q.customers}::int) as body`,
    );
  }

  satisfaction(
    actor: Actor,
    q: ReportRead & { unit: SatisfactionReportOut["period_unit"] },
  ): Promise<SatisfactionCounts> {
    return this.call(
      actor,
      sql`select core.satisfaction_report(${q.from}::date, ${q.to}::date, ${q.at}::timestamptz, ${q.unit}) as body`,
    );
  }

  private async call<T>(actor: Actor, query: SQL): Promise<T> {
    try {
      return await this.db.withActor(actor, async (tx) => {
        const r = await tx.execute(query);
        return (r.rows[0] as { body: T }).body;
      });
    } catch (error) {
      if (pgCode(error) === "42501") throw new ApiError("ACCESS_DENIED");
      throw error;
    }
  }
}
