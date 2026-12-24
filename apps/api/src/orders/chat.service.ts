import type { components } from "@fastgo/contract";
import { type SQL, sql } from "drizzle-orm";
import type { Keys } from "../auth/crypto.ts";
import type { RateLimiter } from "../auth/rate-limit.ts";
import type { Db, Tx } from "../db/index.ts";
import type { DeadlockRetryOp } from "../db/retry.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { PROVISIONAL } from "../provisional.ts";
import { definerErrorOf } from "./orders.repo.ts";

type Schemas = components["schemas"];
type Sent = Schemas["ChatMessageSent"];

/**
 * ESP-07: the chat between the customer who ordered and the driver of the delivery. The definers of 0157 check who calls (any other order or
 * mission is "not found"), when the chat is open and how many messages a side may write; the API gives its own clock (RV-08). The text of a
 * message is never logged and never kept outside `core.delivery_messages`.
 */
export class OrderChatService {
  constructor(
    private readonly db: Db,
    private readonly limits: { limiter: RateLimiter; keys: Keys },
    private readonly now: () => Date = () => new Date(),
  ) {}

  readOrder(actor: Actor, orderId: string): Promise<Schemas["OrderChat"]> {
    const at = this.now().toISOString();
    return this.query(
      actor,
      sql`select core.order_chat(${orderId}::uuid, ${at}::timestamptz, ${PROVISIONAL.chatKeepDays}::integer) as r`,
    );
  }

  readMission(actor: Actor, missionId: string): Promise<Schemas["MissionChat"]> {
    const at = this.now().toISOString();
    return this.query(
      actor,
      sql`select core.mission_chat(${missionId}::uuid, ${at}::timestamptz, ${PROVISIONAL.chatKeepDays}::integer) as r`,
    );
  }

  sendOrder(actor: Actor, orderId: string, text: string): Promise<Sent> {
    return this.send(
      actor,
      text,
      "sendOrderChatMessage",
      (body, at) =>
        sql`select core.send_order_message(${orderId}::uuid, ${body}, ${at}::timestamptz, ${PROVISIONAL.chatMaxMessages}::integer) as r`,
    );
  }

  sendMission(actor: Actor, missionId: string, text: string): Promise<Sent> {
    return this.send(
      actor,
      text,
      "sendMissionChatMessage",
      (body, at) =>
        sql`select core.send_mission_message(${missionId}::uuid, ${body}, ${at}::timestamptz, ${PROVISIONAL.chatMaxMessages}::integer) as r`,
    );
  }

  async markOrderRead(actor: Actor, orderId: string, upTo: string): Promise<void> {
    const at = this.now().toISOString();
    await this.query(
      actor,
      sql`select core.read_order_chat(${orderId}::uuid, ${upTo}::uuid, ${at}::timestamptz) as r`,
    );
  }

  async markMissionRead(actor: Actor, missionId: string, upTo: string): Promise<void> {
    const at = this.now().toISOString();
    await this.query(
      actor,
      sql`select core.read_mission_chat(${missionId}::uuid, ${upTo}::uuid, ${at}::timestamptz) as r`,
    );
  }

  private async send(
    actor: Actor,
    text: string,
    op: DeadlockRetryOp,
    statement: (body: string, at: string) => SQL,
  ): Promise<Sent> {
    const body = text.trim();
    if (!body) throw new ApiError("VALIDATION_FAILED", [{ name: "text", reason: "required" }]);
    // RV-22: PostgreSQL text cannot hold a NUL (22021): a 400 here, not a 500 from the query.
    if (body.includes("\u0000"))
      throw new ApiError("VALIDATION_FAILED", [{ name: "text", reason: "invalid" }]);
    // Before the transaction: it writes in Redis, so a deadlock retry must not count twice (retry.ts).
    const hit = await this.limits.limiter.hit(
      this.limits.keys.mac("chat-send", actor.userId),
      PROVISIONAL.chatPerMinute,
      60_000,
    );
    if (!hit.allowed)
      throw new ApiError("TOO_MANY_ATTEMPTS", [], Math.max(1, Math.ceil(hit.retryAfterMs / 1000)));
    const at = this.now().toISOString();
    const result = await this.query<Sent | { refused: string }>(actor, statement(body, at), op);
    if ("refused" in result)
      throw new ApiError("STATE_CONFLICT", [{ name: "chat", reason: result.refused }]);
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
