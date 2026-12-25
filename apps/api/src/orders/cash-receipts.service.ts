import type { components } from "@fastgo/contract";
import { sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import type { Actor } from "../http/session.ts";
import { definerErrorOf } from "./orders.repo.ts";

type Schemas = components["schemas"];

/** LIV-08: the cash receipts of an order, for the customer who ordered. The definer of 0166 checks the owner (any other order is "not found"). */
export class OrderCashReceiptsService {
  constructor(private readonly db: Db) {}

  async read(actor: Actor, orderId: string): Promise<Schemas["OrderCashReceipts"]> {
    try {
      return await this.db.withActor(actor, async (tx) => {
        const row = (
          await tx.execute(sql`select gestion.order_cash_receipts(${orderId}::uuid) as r`)
        ).rows[0] as { r: Schemas["OrderCashReceipts"]["items"] };
        return { items: row.r };
      });
    } catch (error) {
      throw definerErrorOf(error) ?? error;
    }
  }
}
