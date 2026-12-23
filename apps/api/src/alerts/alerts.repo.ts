import type { components } from "@fastgo/contract";
import { sql, type SQL } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import { pgCode, pgHint } from "../db/retry.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { definerErrorOf } from "../orders/orders.repo.ts";

export type StaffAlert = components["schemas"]["StaffAlert"];
export type StaffAlertList = components["schemas"]["StaffAlertList"];
export type StaffAlertQuery = {
  state?: string;
  kind?: string;
  cursor?: string;
  limit: number;
};

// The cursor is the id of the last alert of the page; the definer reads its time back, to the microsecond.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const badCursor = () => new ApiError("VALIDATION_FAILED", [{ name: "cursor", reason: "invalid" }]);

/** RA7: the two definers of 0113. Each checks the STORED account of the caller (RV-19) and reads the alerts of its role only. */
export class AlertsRepo {
  constructor(private readonly db: Db) {}

  private async out<T>(actor: Actor, query: SQL): Promise<T> {
    try {
      return await this.db.withActor(
        actor,
        async (tx) => ((await tx.execute(query)).rows[0] as { out: T }).out,
      );
    } catch (error) {
      if (pgCode(error) === "55000" && pgHint(error) === "settled")
        throw new ApiError("STATE_CONFLICT", [{ name: "handled", reason: "settled" }]);
      throw definerErrorOf(error) ?? error;
    }
  }

  async list(actor: Actor, q: StaffAlertQuery): Promise<StaffAlertList> {
    const after = q.cursor ? Buffer.from(q.cursor, "base64url").toString("utf8") : null;
    if (after !== null && !UUID.test(after)) throw badCursor();
    const page = await this.out<{
      items: StaffAlert[];
      next: string | null;
      open_count: number;
    } | null>(
      actor,
      sql`select core.staff_alert_page(${q.state ?? null}::text, ${q.kind ?? null}::text, ${after}::uuid, ${q.limit}::integer) as out`,
    );
    if (page === null) throw badCursor();
    return {
      items: page.items,
      next_cursor: page.next === null ? null : Buffer.from(page.next, "utf8").toString("base64url"),
      open_count: page.open_count,
    };
  }

  setHandled(actor: Actor, id: string, handled: boolean, at: Date): Promise<StaffAlert> {
    return this.out<StaffAlert>(
      actor,
      sql`select core.set_staff_alert_handled(${id}::uuid, ${handled}::boolean, ${at.toISOString()}::timestamptz) as out`,
    );
  }
}
