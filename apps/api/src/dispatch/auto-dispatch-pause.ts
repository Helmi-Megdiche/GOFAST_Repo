import type { components } from "@fastgo/contract";
import { sql } from "drizzle-orm";
import type { Db, Tx } from "../db/index.ts";
import { pgCode, pgHint } from "../db/retry.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";

type Pause = components["schemas"]["AutoDispatchPause"];

/**
 * BO-15 (ZA6, DR08): the pause of automatic dispatch. The definers of 0189 check the stored role of the caller, lock, write and audit; they
 * are given the API's clock (RV-08).
 */
export class AutoDispatchPauses {
  private readonly now: () => Date;
  constructor(
    private readonly db: Db,
    now?: () => Date,
  ) {
    this.now = now ?? (() => new Date());
  }

  /** `POST /v1/dispatch/pauses`: the pause in force, made now unless one already is. */
  async pause(actor: Actor): Promise<Pause> {
    return this.run(actor, async (tx) => {
      const r = await tx.execute(
        sql`select core.pause_auto_dispatch(${this.now().toISOString()}::timestamptz) as r`,
      );
      return (r.rows as { r: Pause }[])[0]!.r;
    });
  }

  /** `DELETE /v1/dispatch/pauses/:id`: ends that pause; one already over is left as it is. */
  async resume(actor: Actor, id: string): Promise<void> {
    await this.run(actor, async (tx) => {
      await tx.execute(
        sql`select core.resume_auto_dispatch(${id}::uuid, ${this.now().toISOString()}::timestamptz)`,
      );
    });
  }

  private async run<T>(actor: Actor, fn: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.db.withActor(actor, fn);
    } catch (error) {
      const code = pgCode(error);
      if (code === "42501") throw new ApiError("ACCESS_DENIED");
      if (code === "P0002") throw new ApiError("NOT_FOUND");
      if (code === "55000" && pgHint(error) === "autoDispatchOff")
        throw new ApiError("STATE_CONFLICT", [
          { name: "auto_dispatch", reason: "autoDispatchOff" },
        ]);
      throw error;
    }
  }
}
