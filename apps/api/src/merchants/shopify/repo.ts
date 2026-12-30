import type { components } from "@fastgo/contract";
import { isStorableTimestamp } from "@fastgo/domain";
import { sql } from "drizzle-orm";
import type { Db, Tx } from "../../db/index.ts";
import { TIMED_CURSOR } from "../../http/cursor.ts";
import type { Actor } from "../../http/session.ts";
import type { ShopifySettings } from "./payload.ts";

/** The delivery being made, saved BEFORE the call and sent again unchanged until it is answered: never two deliveries. */
export type Request = {
  body: components["schemas"]["PartnerOrderCreate"];
  call: string;
  company_id: string;
  mode: "live" | "test";
  sent: boolean;
  /** Made at, in ms: PartnerOrdersService remembers a call for a day only. */
  at: number;
};

export type ShopActor = {
  company_id: string;
  company_name: string;
  account_id: string;
  mode: "live" | "test";
  last4: string;
};

export type OrderRow = {
  id: string;
  shop: string;
  shopify_id: string;
  name: string;
  state: "queued" | "waiting" | "sent" | "refused" | "skipped";
  reason: string | null;
  city: string | null;
  asked: boolean;
  request: Request | null;
  attempts: number;
  order_id: string | null;
  mode: "live" | "test" | null;
  tracking_number: string | null;
  canceled_in_shop: boolean;
  data_requested_at: Date | null;
  changed_at: Date;
};

export type Shop = {
  settings: ShopifySettings | null;
  connected_at: Date | null;
  looked_at: Date | null;
};

/** The merchant actor of a shop's company, as a partner request is. */
export const merchantOf = (a: ShopActor, mode: "live" | "test" = a.mode): Actor => ({
  userId: a.account_id,
  accountId: a.company_id,
  role: "merchant",
  apiKeyMode: mode,
});

/** After this, a call may no longer be remembered: it is never sent again by itself (WooCommerce's GIVE_UP). */
export const GIVE_UP_MS = 20 * 3_600_000;

const actorIn = async (tx: Tx, shop: string, at: string): Promise<ShopActor | null> =>
  ((await tx.execute(sql`select * from core.shopify_actor(${shop}, ${at}::timestamptz)`))
    .rows[0] as ShopActor | undefined) ?? null;

const date = (v: unknown) => (v === null ? null : new Date(v as string));
const orderOf = (r: Record<string, unknown>): OrderRow => ({
  ...(r as unknown as OrderRow),
  data_requested_at: date(r.data_requested_at),
  changed_at: new Date(r.changed_at as string),
});

/** Nothing more leaves: a queued order is refused (`unknown` when its call may have left), a kept request is erased. */
const dropWaiting = (tx: Tx, shop: string, at: string) =>
  tx.execute(sql`
    update core.shopify_orders set
      state = case when state = 'queued' then 'refused' else state end,
      reason = case when state <> 'queued' then reason when request ->> 'sent' = 'true' then 'unknown' else 'notConnected' end,
      request = null, changed_at = ${at}::timestamptz
     where shop = ${shop} and (state = 'queued' or request is not null)`);

/** What the app login reads and writes of one shop (RLS: `Db.withShop`). */
export class ShopifyRepo {
  constructor(private readonly db: Db) {}

  actor(shop: string, at: Date): Promise<ShopActor | null> {
    return this.db.withShop(shop, (tx) => actorIn(tx, shop, at.toISOString()));
  }

  async shop(shop: string): Promise<Shop | null> {
    const r = await this.db.withShop(shop, (tx) =>
      tx.execute(
        sql`select settings, connected_at, looked_at from core.shopify_shops where shop = ${shop}`,
      ),
    );
    const row = r.rows[0];
    return row
      ? {
          settings: row.settings as ShopifySettings | null,
          connected_at: date(row.connected_at),
          looked_at: date(row.looked_at),
        }
      : null;
  }

  /** `core.partner_key_actor`: the working key of this hash. */
  async keyOf(hash: string, at: Date) {
    const r = await this.db.withNoActor((tx) =>
      tx.execute(
        sql`select * from core.partner_key_actor(${hash}, ${at.toISOString()}::timestamptz)`,
      ),
    );
    return r.rows[0] as { key_id: string; company_id: string; mode: string } | undefined;
  }

  /** `connected_at` moves only when the company or the mode changes, or the shop was not connected. */
  async connect(shop: string, key: { key_id: string; company_id: string; mode: string }, at: Date) {
    const stamp = at.toISOString();
    await this.db.withShop(shop, async (tx) => {
      await tx.execute(sql`
        insert into core.shopify_shops (shop, created_at) values (${shop}, ${stamp}::timestamptz)
        on conflict (shop) do nothing`);
      // The stored company, not the actor: a revoked key has none, and the orders of the gap must still be found by the look.
      const before = (
        await tx.execute(
          sql`select company_id, mode from core.shopify_shops where shop = ${shop} for update`,
        )
      ).rows[0];
      const same = before?.company_id === key.company_id && before.mode === key.mode;
      await tx.execute(
        same
          ? sql`update core.shopify_shops set key_id = ${key.key_id}::uuid, next_look_at = ${stamp}::timestamptz where shop = ${shop}`
          : sql`update core.shopify_shops set key_id = ${key.key_id}::uuid, company_id = ${key.company_id}::uuid, mode = ${key.mode}, connected_at = ${stamp}::timestamptz,
                  looked_at = null, next_look_at = ${stamp}::timestamptz where shop = ${shop}`,
      );
    });
  }

  /** `notAfter`: an event older than the connection is ignored (a reinstall within seconds, RV-25). */
  async disconnect(shop: string, at: Date, notAfter: Date | null = null): Promise<void> {
    const stamp = at.toISOString();
    await this.db.withShop(shop, async (tx) => {
      const r = await tx.execute(sql`
        update core.shopify_shops set key_id = null, company_id = null, mode = null, connected_at = null
         where shop = ${shop} and connected_at is not null
           and (${notAfter?.toISOString() ?? null}::timestamptz is null or connected_at <= ${notAfter?.toISOString() ?? null}::timestamptz)
         returning shop`);
      if (r.rows.length > 0) await dropWaiting(tx, shop, stamp);
    });
  }

  async remove(shop: string, notAfter: Date | null): Promise<void> {
    const t = notAfter?.toISOString() ?? null;
    await this.db.withShop(shop, (tx) =>
      tx.execute(sql`
        delete from core.shopify_shops where shop = ${shop}
           and (connected_at is null or ${t}::timestamptz is null or connected_at <= ${t}::timestamptz)`),
    );
  }

  /** The orders that wait for a payment are read again: the name of the payment at the door may be what was wrong. */
  async saveSettings(shop: string, settings: ShopifySettings, at: Date): Promise<void> {
    const stamp = at.toISOString();
    await this.db.withShop(shop, async (tx) => {
      await tx.execute(
        sql`update core.shopify_shops set settings = ${JSON.stringify(settings)}::jsonb where shop = ${shop}`,
      );
      await tx.execute(sql`
        update core.shopify_orders set state = 'queued', reason = null, attempts = 0, next_attempt_at = ${stamp}::timestamptz,
          changed_at = ${stamp}::timestamptz
         where shop = ${shop} and state = 'waiting' and reason = 'notPaid'`);
    });
  }

  /** orders/create and orders/paid: a new row, or one that waited for its payment. */
  async arrived(shop: string, shopifyId: string, at: Date): Promise<void> {
    const stamp = at.toISOString();
    await this.db.withShop(shop, (tx) =>
      tx.execute(sql`
        insert into core.shopify_orders as o (shop, shopify_id, state, next_attempt_at, created_at, changed_at)
          values (${shop}, ${shopifyId}::bigint, 'queued', ${stamp}::timestamptz, ${stamp}::timestamptz, ${stamp}::timestamptz)
        on conflict (shop, shopify_id) do update
          set state = 'queued', reason = null, attempts = 0, next_attempt_at = excluded.next_attempt_at, changed_at = excluded.changed_at
          where o.state = 'waiting' and o.reason = 'notPaid'`),
    );
  }

  /**
   * orders/cancelled. A row that may already stand for a delivery (`sent`, `unknown`, queued with its call out) is not hidden: it says
   * the shop canceled it. No row: a skipped one, so that a late orders/create does nothing.
   */
  async canceled(shop: string, shopifyId: string, at: Date): Promise<void> {
    const stamp = at.toISOString();
    await this.db.withShop(shop, async (tx) => {
      const made = await tx.execute(sql`
        insert into core.shopify_orders (shop, shopify_id, state, reason, next_attempt_at, created_at, changed_at)
          values (${shop}, ${shopifyId}::bigint, 'skipped', 'canceledInShop', ${stamp}::timestamptz, ${stamp}::timestamptz, ${stamp}::timestamptz)
        on conflict (shop, shopify_id) do nothing returning id`);
      if (made.rows.length > 0) return;
      await tx.execute(sql`
        update core.shopify_orders set canceled_in_shop = true, changed_at = ${stamp}::timestamptz
         where shop = ${shop} and shopify_id = ${shopifyId}::bigint and not canceled_in_shop
           and (state = 'sent' or reason = 'unknown' or (state = 'queued' and request ->> 'sent' = 'true'))`);
      await tx.execute(sql`
        update core.shopify_orders set state = 'skipped', reason = 'canceledInShop', request = null, changed_at = ${stamp}::timestamptz
         where shop = ${shop} and shopify_id = ${shopifyId}::bigint and state in ('queued', 'waiting', 'refused')
           and reason is distinct from 'unknown' and not (state = 'queued' and coalesce(request ->> 'sent', '') = 'true')`);
    });
  }

  /** customers/redact: the personal data goes, the row stays (else the hourly look would send the order again). */
  async redact(shop: string, ids: string[], at: Date): Promise<void> {
    await this.db.withShop(shop, (tx) =>
      tx.execute(sql`
        update core.shopify_orders set name = '', city = null,
          -- one more try: a send that already read the order writes nothing back
          attempts = case when state = 'queued' then attempts + 1 else attempts end,
          state = case when state = 'queued' and request ->> 'sent' = 'true' then 'refused' else state end,
          reason = case when state = 'queued' and request ->> 'sent' = 'true' then 'unknown' else reason end,
          request = null, changed_at = ${at.toISOString()}::timestamptz
         where shop = ${shop} and shopify_id = any(${sql.param(ids)}::bigint[])`),
    );
  }

  async dataRequested(shop: string, ids: string[], at: Date): Promise<void> {
    const stamp = at.toISOString();
    await this.db.withShop(shop, (tx) =>
      tx.execute(sql`
        update core.shopify_orders set data_requested_at = ${stamp}::timestamptz, changed_at = ${stamp}::timestamptz
         where shop = ${shop} and shopify_id = any(${sql.param(ids)}::bigint[])`),
    );
  }

  async order(shop: string, id: string): Promise<OrderRow | null> {
    const r = await this.db.withShop(shop, (tx) =>
      tx.execute(sql`select * from core.shopify_orders where id = ${id}::uuid and shop = ${shop}`),
    );
    return r.rows[0] ? orderOf(r.rows[0]) : null;
  }

  async list(shop: string, limit: number, cursor?: string) {
    let after = sql`true`;
    if (cursor !== undefined) {
      const m = TIMED_CURSOR.exec(Buffer.from(cursor, "base64url").toString("utf8"));
      if (!m || !isStorableTimestamp(m[1]!)) return "badCursor" as const;
      after = sql`(changed_at, id) < (${m[1]!}::timestamptz, ${m[2]!}::uuid)`;
    }
    const r = await this.db.withShop(shop, (tx) =>
      tx.execute(sql`
        select *, to_char(changed_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at_text
          from core.shopify_orders where shop = ${shop} and ${after}
         order by changed_at desc, id desc limit ${limit + 1}`),
    );
    const rows = r.rows.slice(0, limit);
    const last = rows.at(-1);
    return {
      rows: rows.map(orderOf),
      next_cursor:
        r.rows.length > limit && last
          ? Buffer.from(`${String(last.at_text)}|${String(last.id)}`, "utf8").toString("base64url")
          : null,
    };
  }

  /** A person sends it (again). False: the row moved since it was read. */
  async requeue(
    row: OrderRow,
    o: { city: string | null; keep: boolean },
    at: Date,
  ): Promise<boolean> {
    const stamp = at.toISOString();
    const r = await this.db.withShop(row.shop, (tx) =>
      tx.execute(sql`
        update core.shopify_orders set state = 'queued', reason = null, city = coalesce(${o.city}, city), asked = true,
          request = case when ${o.keep}::boolean then request else null end, attempts = 0, next_attempt_at = ${stamp}::timestamptz,
          order_id = null, mode = null, tracking_number = null, sent_at = null, canceled_in_shop = false,
          pushed_status = null, push_attempts = 0, push_next_at = null, push_error = null, changed_at = ${stamp}::timestamptz
         where id = ${row.id}::uuid and shop = ${row.shop} and state = ${row.state} and reason is not distinct from ${row.reason}
         returning id`),
    );
    return r.rows.length > 0;
  }
}
