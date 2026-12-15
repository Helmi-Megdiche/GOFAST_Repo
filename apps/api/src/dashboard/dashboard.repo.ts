import { sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import type { DashboardBody, DashboardPeriod, DashboardPort } from "./dashboard.service.ts";

/** The pg error code, wrapped by the driver in `cause`. */
const pgCode = (error: unknown): string | undefined => {
  const e = error as { code?: string; cause?: { code?: string } };
  return e.cause?.code ?? e.code;
};

/**
 * BO-01: one call of the definer `core.dashboard` (0037). Under `fastgo_app` the orders policy leaves out management (DR01 allows it),
 * so the aggregates come from a function owned by `fastgo_order_writer`; it checks the role itself (42501 = 403).
 */
export class DashboardRepo implements DashboardPort {
  constructor(private readonly db: Db) {}

  async read(actor: Actor, period: DashboardPeriod, at: Date): Promise<DashboardBody> {
    try {
      return await this.db.withActor(actor, async (tx) => {
        const r = await tx.execute(
          sql`select core.dashboard(${period}, ${at.toISOString()}::timestamptz) as body`,
        );
        return (r.rows[0] as { body: DashboardBody }).body;
      });
    } catch (error) {
      if (pgCode(error) === "42501") throw new ApiError("ACCESS_DENIED");
      throw error;
    }
  }
}
