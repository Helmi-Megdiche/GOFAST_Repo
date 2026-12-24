import { sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import type { Actor } from "../http/session.ts";
import type { PushPort, PushSubscriptionIn } from "./push.service.ts";

/** FE-13: the table is reached through the definers of 0135 and 0160 only; they take the account from the actor. */
export class PushRepo implements PushPort {
  constructor(private readonly db: Db) {}

  async save(actor: Actor, s: PushSubscriptionIn, at: Date, max: number): Promise<void> {
    await this.db.withActor(actor, (tx) =>
      tx.execute(
        sql`select core.save_push_subscription(${s.endpoint}, ${s.keys.p256dh}, ${s.keys.auth}, ${at}, ${max}::integer)`,
      ),
    );
  }

  async saveDevice(actor: Actor, token: string, at: Date, max: number): Promise<void> {
    await this.db.withActor(actor, (tx) =>
      tx.execute(sql`select core.save_push_device(${token}, ${at}, ${max}::integer)`),
    );
  }

  async remove(actor: Actor, endpoint: string): Promise<void> {
    await this.db.withActor(actor, (tx) =>
      tx.execute(sql`select core.delete_push_subscription(${endpoint})`),
    );
  }
}
