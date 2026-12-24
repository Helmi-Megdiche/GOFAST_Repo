import { sql, type SQL } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import type {
  DelayCounts,
  DriverCounts,
  ReportCounts,
  ReportPeriod,
  ReportRead,
  ReportsPort,
} from "./reports.service.ts";

/** The pg error code, wrapped by the driver in `cause`. */
export const pgCode = (error: unknown): string | undefined => {
  const e = error as { code?: string; cause?: { code?: string } };
  return e.cause?.code ?? e.code;
};

/** BO-17: one call of a report definer (0096, 0139), which checks the role itself (42501 = 403). */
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
