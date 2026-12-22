import { sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import type { ReportCounts, ReportPeriod, ReportsPort } from "./reports.service.ts";

/** The pg error code, wrapped by the driver in `cause`. */
export const pgCode = (error: unknown): string | undefined => {
  const e = error as { code?: string; cause?: { code?: string } };
  return e.cause?.code ?? e.code;
};

/** BO-17: one call of the definer `core.orders_report` (0096), which checks the role itself (42501 = 403). */
export class ReportsRepo implements ReportsPort {
  constructor(private readonly db: Db) {}

  async read(actor: Actor, q: ReportPeriod & { customers: number }): Promise<ReportCounts> {
    try {
      return await this.db.withActor(actor, async (tx) => {
        const r = await tx.execute(
          sql`select core.orders_report(${q.from}::date, ${q.to}::date, ${q.customers}::int) as body`,
        );
        return (r.rows[0] as { body: ReportCounts }).body;
      });
    } catch (error) {
      if (pgCode(error) === "42501") throw new ApiError("ACCESS_DENIED");
      throw error;
    }
  }
}
