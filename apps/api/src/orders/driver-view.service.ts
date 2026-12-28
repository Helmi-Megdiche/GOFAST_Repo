import type { components } from "@fastgo/contract";
import { sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import type { Actor } from "../http/session.ts";
import { PROVISIONAL } from "../provisional.ts";
import { definerErrorOf } from "./orders.repo.ts";

type Schemas = components["schemas"];

/**
 * SUI-06: the driver of a delivery under way, for the customer who ordered. The definer of 0151 checks the owner (any other order is "not
 * found") and says when and which point; the API gives its own clock (RV-08). Neither the name nor the point is logged.
 */
export class OrderDriverService {
  constructor(
    private readonly db: Db,
    private readonly now: () => Date = () => new Date(),
    /** SUI-08: masked calls are on. */
    private readonly callsOn = false,
  ) {}

  async read(actor: Actor, orderId: string): Promise<Schemas["DeliveryDriver"]> {
    try {
      return await this.db.withActor(actor, async (tx) => {
        const row = (
          await tx.execute(
            sql`select core.order_driver(${orderId}::uuid, ${this.now().toISOString()}::timestamptz,
                  ${PROVISIONAL.driverViewMaxAccuracyM}::double precision) as r`,
          )
        ).rows[0] as { r: Schemas["DeliveryDriver"] };
        // SUI-08: the window of a call is the one of this view (the delivery under way)
        return { ...row.r, can_call: this.callsOn && row.r.state === "onTheWay" };
      });
    } catch (error) {
      throw definerErrorOf(error) ?? error;
    }
  }
}
