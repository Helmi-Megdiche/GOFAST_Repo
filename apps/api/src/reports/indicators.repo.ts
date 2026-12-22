import { sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import type { IndicatorFigures, IndicatorsPort } from "./indicators.service.ts";
import { pgCode } from "./reports.repo.ts";

/** GES-04: one call of the definer `gestion.indicators` (0102), which checks the role itself (42501 = 403). */
export class IndicatorsRepo implements IndicatorsPort {
  constructor(private readonly db: Db) {}

  async read(actor: Actor, q: { month: string; at: string }): Promise<IndicatorFigures> {
    try {
      return await this.db.withActor(actor, async (tx) => {
        const r = await tx.execute(
          sql`select gestion.indicators(${q.month}::date, ${q.at}::timestamptz) as body`,
        );
        return (r.rows[0] as { body: IndicatorFigures }).body;
      });
    } catch (error) {
      if (pgCode(error) === "42501") throw new ApiError("ACCESS_DENIED");
      throw error;
    }
  }
}
