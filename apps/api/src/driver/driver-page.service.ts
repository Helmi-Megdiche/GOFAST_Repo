import type { components } from "@fastgo/contract";
import { sql, type SQL } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import type { Actor } from "../http/session.ts";
import { definerErrorOf } from "../orders/orders.repo.ts";
import { PROVISIONAL } from "../provisional.ts";

type Schemas = components["schemas"];

/**
 * BO-11, screen A13: what a driver did over the last days, and the cash they hold (DR27). The definers of 0119 read the caller's stored
 * role, find the driver and count; the API gives its own clock (RV-08) and the number of days.
 */
export class DriverPageService {
  constructor(
    private readonly db: Db,
    private readonly now: () => Date = () => new Date(),
  ) {}

  performance(actor: Actor, id: string): Promise<Schemas["DriverPerformance"]> {
    return this.read(
      actor,
      sql`select core.driver_performance(${id}::uuid, ${this.at()}::timestamptz, ${PROVISIONAL.driverPageDays}::integer) as r`,
    );
  }

  /** ESP-07: the latest ratings of the same days (0144), never a name. */
  ratings(actor: Actor, id: string): Promise<Schemas["DriverRatings"]> {
    return this.read(
      actor,
      sql`select core.driver_ratings(${id}::uuid, ${this.at()}::timestamptz, ${PROVISIONAL.driverPageDays}::integer,
            ${PROVISIONAL.driverRatingsShown}::integer) as r`,
    );
  }

  cash(actor: Actor, id: string): Promise<Schemas["DriverCash"]> {
    return this.read(
      actor,
      sql`select gestion.driver_cash(${id}::uuid, ${this.at()}::timestamptz, ${PROVISIONAL.driverPageDays}::integer) as r`,
    );
  }

  private at(): string {
    return this.now().toISOString();
  }

  private async read<T>(actor: Actor, query: SQL): Promise<T> {
    try {
      return await this.db.withActor(actor, async (tx) => {
        const row = (await tx.execute(query)).rows[0] as { r: T };
        return row.r;
      });
    } catch (error) {
      throw definerErrorOf(error) ?? error;
    }
  }
}
