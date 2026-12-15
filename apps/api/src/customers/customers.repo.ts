import { sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import { definerErrorOf } from "../orders/orders.repo.ts";
import type { Actor } from "../http/session.ts";
import type { CustomerLookupOut, CustomersPort } from "./customers.service.ts";

/** The customer lookup of BO-04: one definer, `core.find_customer` (0039). The app login has no other way to a stranger's account by phone. */
export class CustomersRepo implements CustomersPort {
  constructor(private readonly db: Db) {}

  async find(actor: Actor, phone: string): Promise<CustomerLookupOut | null> {
    try {
      return await this.db.withActor(actor, async (tx) => {
        const r = await tx.execute(sql`select core.find_customer(${phone}) as c`);
        return ((r.rows as Record<string, unknown>[])[0]?.c as CustomerLookupOut | null) ?? null;
      });
    } catch (error) {
      throw definerErrorOf(error) ?? error;
    }
  }
}
