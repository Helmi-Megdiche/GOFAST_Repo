import { randomUUID } from "node:crypto";
import type { components } from "@fastgo/contract";
import { encryptSecret } from "../../auth/totp.ts";
import { ApiError } from "../../http/errors.ts";
import type { Actor } from "../../http/session.ts";
import { isWebhookUrl } from "./address.ts";
import { newWebhookSecret, secretText } from "./signature.ts";

export type WebhookOut = components["schemas"]["Webhook"];
export type WebhookCreatedOut = components["schemas"]["WebhookCreated"];
export type WebhookMode = WebhookOut["mode"];
/** Every webhook gets every event; `order.weight_price_changed` is only ever written for a live one (0167). */
export const WEBHOOK_EVENTS: WebhookOut["events"] = [
  "order.status_changed",
  "order.weight_price_changed",
];
export type NewWebhook = { id: string; mode: WebhookMode; url: string; sealed: Buffer };
export type WebhooksPort = {
  /** `mode` null: both environments. */
  list(actor: Actor, mode: WebhookMode | null): Promise<WebhookOut[]>;
  create(actor: Actor, webhook: NewWebhook, at: Date): Promise<void>;
  remove(actor: Actor, id: string, mode: WebhookMode | null): Promise<void>;
};

/**
 * XA4 (PRO-07, EX13): the webhooks of the merchant's company, for the merchant space (`mode` null) and for an API key (its own mode).
 * The database decides who may do what.
 */
export class WebhooksService {
  private readonly now: () => Date;
  constructor(
    private readonly d: {
      port: WebhooksPort;
      /** WEBHOOK_SECRET_KEY; without it nothing is created. */
      key?: Buffer;
      now?: () => Date;
    },
  ) {
    this.now = d.now ?? (() => new Date());
  }

  list(actor: Actor, mode: WebhookMode | null): Promise<WebhookOut[]> {
    return this.d.port.list(actor, mode);
  }

  /** The secret is in this answer and nowhere else: the database gets it sealed. */
  async create(actor: Actor, mode: WebhookMode, url: string): Promise<WebhookCreatedOut> {
    if (!this.d.key) throw new ApiError("PROVIDER_UNAVAILABLE");
    if (!isWebhookUrl(url))
      throw new ApiError("RULE_REFUSED", [{ name: "url", reason: "urlNotAllowed" }]);
    const id = randomUUID();
    const secret = newWebhookSecret();
    const at = this.now();
    await this.d.port.create(
      actor,
      { id, mode, url, sealed: encryptSecret(secret, this.d.key, id) },
      at,
    );
    return {
      webhook: {
        id,
        mode,
        url,
        events: [...WEBHOOK_EVENTS],
        created_at: at.toISOString(),
        last_delivery: null,
      },
      secret: secretText(secret),
    };
  }

  remove(actor: Actor, id: string, mode: WebhookMode | null): Promise<void> {
    return this.d.port.remove(actor, id, mode);
  }
}
