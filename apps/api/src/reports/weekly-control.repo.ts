import { sql, type SQL } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import { pgHint } from "../db/retry.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { pgCode } from "./reports.repo.ts";
import type {
  WeeklyControlCheckOut,
  WeeklyControlFigures,
  WeeklyControlPort,
} from "./weekly-control.service.ts";

/** R706: one call of a definer of 0105 each, which checks the role itself (42501 = 403). */
export class WeeklyControlRepo implements WeeklyControlPort {
  constructor(private readonly db: Db) {}

  async read(actor: Actor, q: { week: string; at: string }): Promise<WeeklyControlFigures> {
    return this.call(
      actor,
      sql`select gestion.weekly_control(${q.week}::date, ${q.at}::timestamptz) as body`,
    );
  }

  async check(actor: Actor, q: { week: string; at: string }): Promise<WeeklyControlCheckOut> {
    return this.call(
      actor,
      sql`select gestion.check_week(${q.week}::date, ${q.at}::timestamptz) as body`,
    );
  }

  private async call<T>(actor: Actor, statement: SQL): Promise<T> {
    try {
      return await this.db.withActor(actor, async (tx) => {
        const r = await tx.execute(statement);
        return (r.rows[0] as { body: T }).body;
      });
    } catch (error) {
      if (pgCode(error) === "42501") throw new ApiError("ACCESS_DENIED");
      // `check_week`: a cash gap of the week is still to decide. (`running` is refused by the service first.)
      if (pgCode(error) === "22023" && pgHint(error) === "openGaps")
        throw new ApiError("RULE_REFUSED", [{ name: "week", reason: "openGaps" }]);
      throw error;
    }
  }
}
