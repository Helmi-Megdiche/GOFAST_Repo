import { Logger } from "@nestjs/common";
import type { components } from "@fastgo/contract";
import { type SQL, sql } from "drizzle-orm";
import type { Keys } from "../auth/crypto.ts";
import type { RateLimiter } from "../auth/rate-limit.ts";
import type { Db, Tx } from "../db/index.ts";
import type { DeadlockRetryOp } from "../db/retry.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { NotSentError } from "../mail/not-sent.ts";
import { PROVISIONAL } from "../provisional.ts";
import type { CallBridge, CallRequest } from "./call-bridge.ts";
import { definerErrorOf } from "./orders.repo.ts";

type Requested = components["schemas"]["CallRequested"];
/** What `core.store_masked_call` answers (0205). `from` and `to` go to the provider and nowhere else. */
type Start =
  | { refused: string }
  | (Requested & { prior: "requested" | "started" | "unknown" })
  | (Requested & { from: string; to: string });

const refusal = (reason: string) => new ApiError("STATE_CONFLICT", [{ name: "call", reason }]);
const unavailable = (reason: "callNotStarted" | "callUnknown") =>
  new ApiError("PROVIDER_UNAVAILABLE", [{ name: "call", reason }]);

/**
 * SUI-08: a masked call. The definers of 0205 check who calls (any other order or mission is "not found"), the window and the limit, and
 * give the two numbers; the row is committed before the provider is asked (RV-22). No error of the provider is logged: it may quote a
 * number. `bridge` null = calls are off.
 */
export class MaskedCallService {
  private readonly log = new Logger("MaskedCall");

  constructor(
    private readonly db: Db,
    private readonly limits: { limiter: RateLimiter; keys: Keys },
    private readonly bridge: CallBridge | null,
    private readonly now: () => Date = () => new Date(),
    private readonly timeoutMs: number = PROVISIONAL.callProviderTimeoutMs,
  ) {}

  callDriver(actor: Actor, orderId: string, key: string): Promise<Requested> {
    return this.call(
      actor,
      key,
      "createOrderCall",
      (print, on, at) =>
        sql`select core.start_order_call(${orderId}::uuid, ${print}, ${on}, ${at}::timestamptz, ${PROVISIONAL.callMaxPerMission}::integer) as r`,
    );
  }

  callStop(actor: Actor, missionId: string, key: string): Promise<Requested> {
    return this.call(
      actor,
      key,
      "createMissionCall",
      (print, on, at) =>
        sql`select core.start_mission_call(${missionId}::uuid, ${print}, ${on}, ${at}::timestamptz, ${PROVISIONAL.callMaxPerMission}::integer) as r`,
    );
  }

  private async call(
    actor: Actor,
    key: string,
    op: DeadlockRetryOp,
    start: (print: string, on: boolean, at: string) => SQL,
  ): Promise<Requested> {
    // Before the transaction: it writes in Redis, so a deadlock retry must not count twice (retry.ts).
    const hit = await this.limits.limiter.hit(
      this.limits.keys.mac("call-account", actor.userId),
      PROVISIONAL.callPerMinute,
      60_000,
    );
    if (!hit.allowed)
      throw new ApiError("TOO_MANY_ATTEMPTS", [], Math.max(1, Math.ceil(hit.retryAfterMs / 1000)));
    const statement = start(
      this.limits.keys.mac("call-key", key),
      this.bridge !== null,
      this.now().toISOString(),
    );
    const found = await this.query<Start>(actor, statement, op);
    if ("refused" in found) throw refusal(found.refused);
    const answer = { id: found.id, requested_at: found.requested_at };
    if ("prior" in found) {
      if (found.prior === "started") return answer;
      throw unavailable("callUnknown");
    }
    if (!this.bridge) throw refusal("callClosed");
    try {
      await this.connect(this.bridge, {
        from: found.from,
        to: found.to,
        reference: found.id,
        maxSeconds: PROVISIONAL.callMaxSeconds,
      });
    } catch (error) {
      const failed = error instanceof NotSentError;
      this.log.warn(
        `call ${found.id}: ${failed ? "not started" : "no answer from the provider, unknown"}`,
      );
      await this.setState(actor, found.id, failed ? "failed" : "unknown");
      throw unavailable(failed ? "callNotStarted" : "callUnknown");
    }
    await this.setState(actor, found.id, "started");
    return answer;
  }

  private async connect(bridge: CallBridge, request: CallRequest): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const abort = new AbortController();
    const tooLong = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error("the provider did not answer"));
        abort.abort();
      }, this.timeoutMs);
    });
    try {
      await Promise.race([bridge.connect(request, abort.signal), tooLong]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The call is placed or not whatever this writes: a row left `requested` counts in the limit and rings nobody again. */
  private async setState(actor: Actor, id: string, state: "started" | "failed" | "unknown") {
    try {
      await this.query(actor, sql`select core.set_masked_call_state(${id}::uuid, ${state}) as r`);
    } catch {
      this.log.error(`call ${id}: its state could not be written`);
    }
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
