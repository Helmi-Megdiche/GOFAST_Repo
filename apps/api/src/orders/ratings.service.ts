import type { components } from "@fastgo/contract";
import { sql } from "drizzle-orm";
import type { Db, Tx } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { PROVISIONAL } from "../provisional.ts";
import { definerErrorOf } from "./orders.repo.ts";

type Schemas = components["schemas"];

/**
 * ESP-07: the rating of a delivery by the customer who ordered. The definers of 0144 check the owner (any other order is "not found"), the
 * delivery, the delay and the one rating per order; the API gives its own clock (RV-08).
 */
export class OrderRatingsService {
  constructor(
    private readonly db: Db,
    private readonly now: () => Date = () => new Date(),
  ) {}

  read(actor: Actor, orderId: string): Promise<Schemas["OrderRating"]> {
    return this.run(() =>
      this.db.withActor(actor, (tx) => this.state(tx, orderId, this.now().toISOString())),
    );
  }

  rate(
    actor: Actor,
    orderId: string,
    body: Schemas["OrderRatingInput"],
  ): Promise<Schemas["OrderRating"]> {
    const comment = (body.comment ?? "").trim();
    // RV-22: PostgreSQL text cannot hold a NUL (22021): a 400 here, not a 500 from the query.
    if (comment.includes("\u0000"))
      throw new ApiError("VALIDATION_FAILED", [{ name: "comment", reason: "invalid" }]);
    const at = this.now().toISOString();
    return this.run(() =>
      this.db.withActor(
        actor,
        async (tx) => {
          const row = (
            await tx.execute(
              sql`select core.rate_order(${orderId}::uuid, ${body.stars}::integer, ${sql.param(body.tags ?? [])}::text[], ${comment},
                    ${at}::timestamptz, ${PROVISIONAL.ratingDays}::integer) as r`,
            )
          ).rows[0] as { r: string };
          if (row.r !== "ok")
            throw new ApiError("STATE_CONFLICT", [{ name: "stars", reason: row.r }]);
          return this.state(tx, orderId, at);
        },
        "rateOrder",
      ),
    );
  }

  private async state(tx: Tx, orderId: string, at: string): Promise<Schemas["OrderRating"]> {
    const row = (
      await tx.execute(
        sql`select core.order_rating(${orderId}::uuid, ${at}::timestamptz, ${PROVISIONAL.ratingDays}::integer) as r`,
      )
    ).rows[0] as { r: Schemas["OrderRating"] };
    return row.r;
  }

  private async run<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      throw definerErrorOf(error) ?? error;
    }
  }
}
