import type { components } from "@fastgo/contract";
import { type SQL, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/index.ts";
import type { DeadlockRetryOp } from "../db/retry.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { PROVISIONAL } from "../provisional.ts";
import { definerErrorOf } from "./orders.repo.ts";

type Schemas = components["schemas"];
type Added = Schemas["OrderNoteAdded"];

/**
 * ZB7: the staff's internal notes on an order. The definers of 0186 check the stored role of the caller, that the order exists and how many
 * notes it takes; the API gives its own clock (RV-08). The text of a note is never logged and never kept outside `core.order_notes`.
 */
export class OrderNotesService {
  constructor(
    private readonly db: Db,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async list(actor: Actor, orderId: string): Promise<Schemas["OrderNoteList"]> {
    const items = await this.query<Schemas["OrderNote"][]>(
      actor,
      sql`select core.order_note_list(${orderId}::uuid) as r`,
    );
    return { items };
  }

  async add(actor: Actor, orderId: string, text: string): Promise<Added> {
    const body = text.trim();
    if (!body) throw new ApiError("VALIDATION_FAILED", [{ name: "text", reason: "required" }]);
    // RV-22: PostgreSQL text cannot hold a NUL (22021): a 400 here, not a 500 from the query.
    if (body.includes("\u0000"))
      throw new ApiError("VALIDATION_FAILED", [{ name: "text", reason: "invalid" }]);
    const at = this.now().toISOString();
    const result = await this.query<Added | { refused: string }>(
      actor,
      sql`select core.add_order_note(${orderId}::uuid, ${body}, ${at}::timestamptz, ${PROVISIONAL.orderNotesMax}::integer) as r`,
      "createOrderNote",
    );
    if ("refused" in result)
      throw new ApiError("STATE_CONFLICT", [{ name: "note", reason: result.refused }]);
    return result;
  }

  private async query<T>(actor: Actor, statement: SQL, retry?: DeadlockRetryOp): Promise<T> {
    try {
      return await this.db.withActor(
        actor,
        async (tx: Tx) => ((await tx.execute(statement)).rows[0] as { r: T }).r,
        retry,
      );
    } catch (error) {
      throw definerErrorOf(error) ?? error;
    }
  }
}
