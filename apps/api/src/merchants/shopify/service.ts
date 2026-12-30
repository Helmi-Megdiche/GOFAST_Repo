import type { components } from "@fastgo/contract";
import { ApiError } from "../../http/errors.ts";
import { jsonbRefuses } from "../../http/text.ts";
import type { PricingService } from "../../pricing/pricing.service.ts";
import type { Keys } from "../../auth/crypto.ts";
import type { RateLimiter } from "../../auth/rate-limit.ts";
import { PROVISIONAL } from "../../provisional.ts";
import { fold } from "../../text/fold.ts";
import { zoneIndex } from "../import/lines.ts";
import { apiKeyHash } from "../partner/partner-keys.ts";
import type {
  PartnerOrderOut,
  PartnerOrdersService,
  WeightPriceAnswerIn,
} from "../partner/partner-orders.service.ts";
import { SHOP_DOMAIN } from "./auth.ts";
import type { ShopifySettings } from "./payload.ts";
import { GIVE_UP_MS, merchantOf, type OrderRow, type ShopActor, type ShopifyRepo } from "./repo.ts";

export type ShopifyShop = components["schemas"]["ShopifyShop"];
export type ShopifyOrder = components["schemas"]["ShopifyOrder"];
export type ShopifySend = components["schemas"]["ShopifySend"];

const KEY = /^fg_(live|test)_[0-9a-f]{64}$/;
const conflict = (name: string, reason: string) =>
  new ApiError("STATE_CONFLICT", [{ name, reason }]);
const refused = (name: string, reason: string) => new ApiError("RULE_REFUSED", [{ name, reason }]);

type Deps = {
  repo: ShopifyRepo;
  partner: Pick<PartnerOrdersService, "get" | "answerWeightPrice">;
  pricing: Pick<PricingService, "listServices">;
  limiter: Pick<RateLimiter, "hit">;
  keys: Pick<Keys, "mac">;
  now?: () => Date;
};

/** An id of a Shopify payload as text: a number or its `gid://shopify/Order/<digits>`, never a float we compute with. */
const idOf = (value: unknown): string | null => {
  const text = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
  return typeof text === "string" && /^\d{1,18}$/.test(text) ? text : null;
};
const idsOf = (value: unknown): string[] =>
  Array.isArray(value) ? value.map(idOf).filter((id) => id !== null) : [];

/** XC8 (PRO-08): the routes of the page inside the Shopify admin, and the events of Shopify. */
export class ShopifyService {
  private readonly now: () => Date;
  constructor(private readonly d: Deps) {
    this.now = d.now ?? (() => new Date());
  }

  async shop(shop: string): Promise<ShopifyShop> {
    const [row, actor] = await Promise.all([
      this.d.repo.shop(shop),
      this.d.repo.actor(shop, this.now()),
    ]);
    return {
      shop,
      connection: actor
        ? { company_name: actor.company_name, mode: actor.mode, key_last4: actor.last4 }
        : null,
      settings: row?.settings ?? null,
    };
  }

  async connect(shop: string, apiKey: string): Promise<ShopifyShop> {
    const at = this.now();
    const typed = apiKey.trim();
    const key = KEY.test(typed) ? await this.d.repo.keyOf(apiKeyHash(typed), at) : undefined;
    if (!key) {
      const { limit, windowMs } = PROVISIONAL.partnerMisses;
      const miss = await this.d.limiter.hit(
        `rl:shopify-miss:${this.d.keys.mac("shopify-miss", shop)}`,
        limit,
        windowMs,
      );
      if (!miss.allowed)
        throw new ApiError(
          "TOO_MANY_ATTEMPTS",
          [],
          Math.max(1, Math.ceil(miss.retryAfterMs / 1000)),
        );
      throw refused("api_key", "unknownKey");
    }
    await this.d.repo.connect(shop, key, at);
    return this.shop(shop);
  }

  async disconnect(shop: string): Promise<ShopifyShop> {
    await this.d.repo.disconnect(shop, this.now());
    return this.shop(shop);
  }

  private async actor(shop: string): Promise<ShopActor> {
    const actor = await this.d.repo.actor(shop, this.now());
    if (!actor) throw conflict("connection", "notConnected");
    return actor;
  }

  private async zoneExists(city: string): Promise<boolean> {
    return zoneIndex((await this.d.pricing.listServices()).zones).has(fold(city));
  }

  async saveSettings(shop: string, settings: ShopifySettings): Promise<ShopifyShop> {
    await this.actor(shop);
    // RV-22: what PostgreSQL cannot keep is a 400, not a 500.
    const bad = Object.entries(settings).filter(
      ([, v]) => typeof v === "string" && jsonbRefuses(v),
    );
    if (bad.length > 0)
      throw new ApiError(
        "VALIDATION_FAILED",
        bad.map(([name]) => ({ name, reason: "invalid" })),
      );
    if (!(await this.zoneExists(settings.pickup_city))) throw refused("pickup_city", "outOfZone");
    if (settings.pickup_to <= settings.pickup_from) throw refused("pickup_to", "slotInvalid");
    await this.d.repo.saveSettings(shop, settings, this.now());
    return this.shop(shop);
  }

  /** The delivery of a sent row as the company reads it now; null when it cannot be read. */
  private async delivery(row: OrderRow, actor: ShopActor | null): Promise<PartnerOrderOut | null> {
    if (!actor || row.state !== "sent") return null;
    try {
      return await this.d.partner.get(merchantOf(actor, row.mode!), row.order_id!);
    } catch (error) {
      if (error instanceof ApiError) return null;
      throw error;
    }
  }

  private out(row: OrderRow, order: PartnerOrderOut | null): ShopifyOrder {
    return {
      id: row.id,
      name: row.name,
      state: row.state,
      reason: row.reason,
      city: row.city,
      test: row.mode === "test",
      tracking_number: row.tracking_number,
      tracking_url: order?.tracking_url ?? null,
      status: order?.status ?? null,
      total_millimes: order?.total_millimes ?? null,
      cod_millimes: order?.cod_total_millimes ?? null,
      weight_price: order?.weight_price ?? null,
      canceled_in_shop: row.canceled_in_shop,
      data_requested_at: row.data_requested_at?.toISOString() ?? null,
      changed_at: row.changed_at.toISOString(),
    };
  }

  async list(shop: string, q: { cursor?: string; limit: number }) {
    const page = await this.d.repo.list(shop, q.limit, q.cursor);
    if (page === "badCursor")
      throw new ApiError("VALIDATION_FAILED", [{ name: "cursor", reason: "invalid" }]);
    const actor = await this.d.repo.actor(shop, this.now());
    const items = await Promise.all(
      page.rows.map(async (row) => this.out(row, await this.delivery(row, actor))),
    );
    return { items, next_cursor: page.next_cursor };
  }

  private async row(shop: string, id: string): Promise<OrderRow> {
    const row = await this.d.repo.order(shop, id);
    if (!row) throw new ApiError("NOT_FOUND");
    return row;
  }

  /** As `Sender::send_now`: never a second delivery. */
  async send(shop: string, id: string, body: ShopifySend): Promise<ShopifyOrder> {
    const row = await this.row(shop, id);
    const actor = await this.actor(shop);
    const at = this.now();
    if (row.state === "queued") return this.out(row, null);
    if (row.state === "sent") {
      const again =
        (row.mode === "test" && actor.mode === "live") ||
        (await this.delivery(row, actor))?.status === "canceled";
      if (!again) throw conflict("state", "alreadySent");
    }
    if (row.reason === "unknown" && !body.checked) throw conflict("state", "notChecked");
    const city = body.city?.trim() ?? null;
    if (city !== null && (jsonbRefuses(city) || !(await this.zoneExists(city))))
      throw refused("city", "outOfZone");
    // The call that may have left is sent again as it was while it is still remembered: it cannot make a second delivery.
    const kept = row.request;
    const keep =
      kept !== null &&
      city === null &&
      !row.canceled_in_shop &&
      kept.company_id === actor.company_id &&
      kept.mode === actor.mode &&
      at.getTime() - kept.at < GIVE_UP_MS;
    await this.d.repo.requeue(row, { city, keep }, at);
    return this.out(await this.row(shop, id), null);
  }

  async answerWeightPrice(shop: string, id: string, body: WeightPriceAnswerIn) {
    const row = await this.row(shop, id);
    const actor = await this.actor(shop);
    if (row.state !== "sent") throw conflict("decision", "notWaiting");
    return this.d.partner.answerWeightPrice(merchantOf(actor, row.mode!), row.order_id!, body);
  }

  /** An event, its signature already checked. Each action is one transaction and can come twice. */
  async event(e: {
    topic: string | undefined;
    shop: string | undefined;
    triggeredAt: string | undefined;
    body: Record<string, unknown>;
  }): Promise<void> {
    const { topic, shop, body } = e;
    if (!shop || !SHOP_DOMAIN.test(shop)) return;
    const at = this.now();
    const triggered = e.triggeredAt ? new Date(e.triggeredAt) : null;
    const before = triggered && !Number.isNaN(triggered.getTime()) ? triggered : null;
    if (topic === "app/uninstalled") return this.d.repo.disconnect(shop, at, before);
    // The signature covers the body, not the header that names the shop.
    if (/^(customers|shop)\//.test(topic ?? "") && body.shop_domain !== shop) return;
    if (topic === "shop/redact") return this.d.repo.remove(shop, before);
    if (!(await this.d.repo.shop(shop))) return;
    if (topic === "customers/redact")
      return this.d.repo.redact(shop, idsOf(body.orders_to_redact), at);
    if (topic === "customers/data_request")
      return this.d.repo.dataRequested(shop, idsOf(body.orders_requested), at);
    const gid = /^gid:\/\/shopify\/Order\/(\d{1,18})$/.exec(String(body.admin_graphql_api_id))?.[1];
    const id = gid ?? idOf(body.id);
    if (!id) return;
    if (topic === "orders/cancelled") return this.d.repo.canceled(shop, id, at);
    if (topic === "orders/create" || topic === "orders/paid") {
      if (await this.d.repo.actor(shop, at)) await this.d.repo.arrived(shop, id, at);
    }
  }
}
