import { sql, type SQL } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import type { BreakdownFigures, IndicatorFigures, IndicatorsPort } from "./indicators.service.ts";
import { pgCode } from "./reports.repo.ts";

/** One call of an indicator definer (0102, 0161), which checks the role itself (42501 = 403). */
export class IndicatorsRepo implements IndicatorsPort {
  constructor(private readonly db: Db) {}

  read(actor: Actor, q: { month: string; at: string }): Promise<IndicatorFigures> {
    return this.call(
      actor,
      sql`select gestion.indicators(${q.month}::date, ${q.at}::timestamptz) as body`,
    );
  }

  breakdown(actor: Actor, q: { month: string; at: string }): Promise<BreakdownFigures> {
    return this.call(
      actor,
      sql`select gestion.indicators_breakdown(${q.month}::date, ${q.at}::timestamptz) as body`,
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
