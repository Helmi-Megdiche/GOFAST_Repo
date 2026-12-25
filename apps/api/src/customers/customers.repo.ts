import { sql, type SQL } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import { definerErrorOf } from "../orders/orders.repo.ts";
import type { Actor } from "../http/session.ts";
import { SMS_TOPIC } from "../auth/outbox-worker.ts";
import type {
  CallerPhoneState,
  CodeSms,
  CustomerLookupOut,
  CustomersPort,
} from "./customers.service.ts";

/**
 * The customers of the phone order (BO-04): the lookup `core.find_customer` (0039) and the two definers of a new caller (0171). The app login
 * has no other way to a stranger's account by phone.
 */
export class CustomersRepo implements CustomersPort {
  constructor(
    private readonly db: Db,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async phoneState(actor: Actor, phone: string): Promise<CallerPhoneState> {
    return (await this.definer(
      actor,
      sql`select core.phone_order_phone_state(${phone}) as c`,
    )) as CallerPhoneState;
  }

  async findOrMake(actor: Actor, phone: string, locale: string): Promise<CustomerLookupOut | null> {
    const at = this.now().toISOString();
    return (await this.definer(
      actor,
      sql`select core.phone_order_caller(${phone}, ${locale}, ${at}::timestamptz) as c`,
    )) as CustomerLookupOut | null;
  }

  async enqueueCode(sms: CodeSms): Promise<void> {
    await this.db.withNoActor((tx) =>
      tx.execute(
        sql`insert into core.outbox (topic, payload) values (${SMS_TOPIC}, ${JSON.stringify(sms)}::jsonb)`,
      ),
    );
  }

  async find(actor: Actor, phone: string): Promise<CustomerLookupOut | null> {
    return (await this.definer(
      actor,
      sql`select core.find_customer(${phone}) as c`,
    )) as CustomerLookupOut | null;
  }

  private async definer(actor: Actor, query: SQL): Promise<unknown> {
    try {
      return await this.db.withActor(actor, async (tx) => {
        const r = await tx.execute(query);
        return (r.rows as Record<string, unknown>[])[0]?.c ?? null;
      });
    } catch (error) {
      throw definerErrorOf(error) ?? error;
    }
  }
}
