import { sql } from "drizzle-orm";
import type { Db, Tx } from "../../db/index.ts";
import { pgCode, pgHint } from "../../db/retry.ts";
import { ApiError } from "../../http/errors.ts";
import type { Actor } from "../../http/session.ts";
import { definerErrorOf } from "../../orders/orders.repo.ts";
import { PROVISIONAL } from "../../provisional.ts";
import {
  type NewWebhook,
  WEBHOOK_EVENTS,
  type WebhookMode,
  type WebhookOut,
  type WebhooksPort,
} from "./webhooks.service.ts";

type Raw = Record<string, unknown>;

/** What 0156 and 0215 raise: a live webhook without an approved contract and the two refusals of an address (422), P0002 and 42501. */
const webhookErrorOf = (error: unknown): ApiError | undefined => {
  const hint = pgHint(error);
  // SEC3 (R104)
  if (pgCode(error) === "55000" && hint === "contractRequired")
    return new ApiError("RULE_REFUSED", [{ name: "mode", reason: hint }]);
  if (pgCode(error) === "55000" && (hint === "alreadyExists" || hint === "tooManyWebhooks"))
    return new ApiError("RULE_REFUSED", [{ name: "url", reason: hint }]);
  return definerErrorOf(error);
};

const iso = (v: unknown): string => new Date(v as string).toISOString();
const webhook = (r: Raw): WebhookOut => ({
  id: r.id as string,
  mode: r.mode as WebhookMode,
  url: r.url as string,
  events: [...WEBHOOK_EVENTS],
  created_at: iso(r.created_at),
  last_delivery:
    r.last_at == null
      ? null
      : { at: iso(r.last_at), ok: r.last_ok as boolean, status: r.last_status as number | null },
});

export class WebhooksRepo implements WebhooksPort {
  constructor(private readonly db: Db) {}

  private async run<T>(actor: Actor, fn: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.db.withActor(actor, fn);
    } catch (error) {
      throw webhookErrorOf(error) ?? error;
    }
  }

  /** The mode and the host only: the path of a URL can hold a token. */
  private audit(
    tx: Tx,
    actor: Actor,
    action: string,
    id: string,
    w: { mode: string; url: string },
  ) {
    const details = JSON.stringify({ mode: w.mode, host: new URL(w.url).hostname });
    return tx.execute(
      sql`insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
          values (${actor.userId}::uuid, ${actor.role}, ${action}, 'webhook', ${id}, ${details}::jsonb)`,
    );
  }

  list(actor: Actor, mode: WebhookMode | null): Promise<WebhookOut[]> {
    return this.run(actor, async (tx) =>
      (await tx.execute(sql`select * from core.webhooks_of(${mode}::text)`)).rows.map((r) =>
        webhook(r as Raw),
      ),
    );
  }

  create(actor: Actor, w: NewWebhook, at: Date): Promise<void> {
    return this.run(actor, async (tx) => {
      await tx.execute(
        sql`select core.create_webhook(${w.id}::uuid, ${w.mode}, ${w.url}, ${w.sealed},
              ${at.toISOString()}::timestamptz, ${PROVISIONAL.webhooksPerCompany}::integer)`,
      );
      await this.audit(tx, actor, "team.webhook_created", w.id, w);
    });
  }

  remove(actor: Actor, id: string, mode: WebhookMode | null): Promise<void> {
    return this.run(actor, async (tx) => {
      const r = await tx.execute(
        sql`select * from core.delete_webhook(${id}::uuid, ${mode}::text)`,
      );
      await this.audit(
        tx,
        actor,
        "team.webhook_deleted",
        id.toLowerCase(),
        r.rows[0] as { mode: string; url: string },
      );
    });
  }
}
