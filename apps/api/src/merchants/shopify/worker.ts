import { cleanFreeText } from "@fastgo/domain";
import { Logger } from "@nestjs/common";
import { BRAND } from "@fastgo/i18n/brand";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { type Db, pgCode } from "../../db/index.ts";
import { recordJobError } from "../../errors/app-errors.ts";
import { ApiError } from "../../http/errors.ts";
import type { PartnerOrderOut, PartnerOrdersService } from "../partner/partner-orders.service.ts";
import { type ShopifyClient, ShopifyError } from "./client.ts";
import { decide, DELIVERED_BY_US, type ShopifyOrderData } from "./payload.ts";
import {
  CREATE_EVENT,
  CREATE_FULFILLMENT,
  FULFILLMENT_QUERY,
  NEW_ORDERS_QUERY,
  ORDER_QUERY,
} from "./queries.ts";
import {
  GIVE_UP_MS,
  merchantOf,
  type OrderRow,
  type Request,
  type ShopActor,
  ShopifyRepo,
} from "./repo.ts";

export const SHOPIFY_EVERY_MS = 2_000;

/** The waits after each try of a send; then every 2 h until GIVE_UP_MS: 13 tries in all. Also those of a status, 8 at most. */
const DELAYS_S = [60, 300, 1_800, 7_200];
const STEADY_S = 7_200;
const MAX_SENDS = 13;
const MAX_PUSHES = 8;
const PER_SHOP = 3;
const IN_FLIGHT = 12;
const LOOK_EVERY_MS = 3_600_000;
const LOOK_PAGES = 20;

/** The statuses Shopify hears of, and the event of each. */
const EVENTS: Record<string, string> = {
  picked_up: "CARRIER_PICKED_UP",
  in_transit: "IN_TRANSIT",
  delivered: "DELIVERED",
  partially_delivered: "FAILURE",
  returned: "FAILURE",
  lost: "FAILURE",
};
const SILENT = ["received", "confirmed", "assigned", "pickup_failed", "canceled"];
/** Rows whose last status was told are done: the words of the index `shopify_orders_followed`, so that a pass reads live orders only. */
const FOLLOWED = sql`(s.pushed_status is null or s.pushed_status not in ('delivered', 'partially_delivered', 'returned', 'lost', 'canceled'))`;

export type ShopifyWorkerDeps = {
  /** The worker login: what is due. */
  worker: Db;
  /** The app login: the actor of a shop, and the orders, made as the company. */
  app: Db;
  partner: Pick<PartnerOrdersService, "create">;
  client: Pick<ShopifyClient, "graphql">;
  webUrl?: string;
  now?: () => Date;
  warn?: (line: string) => void;
};

type Push = {
  id: string;
  shop: string;
  shopify_id: string;
  order_id: string;
  tracking_number: string;
  status: string;
  attempts: number;
  happened_at: string | null;
};
type Look = { shop: string; connected_at: string; looked_at: string | null };

type FulfillmentData = {
  order: {
    fulfillments: {
      id: string;
      status: string;
      trackingInfo: { number: string | null }[];
      events: { nodes: { status: string }[] };
    }[];
    fulfillmentOrders: {
      nodes: {
        id: string;
        status: string;
        deliveryMethod: { methodType: string } | null;
        supportedActions: { action: string }[];
        assignedLocation: { location: { id: string } | null };
      }[];
    };
  } | null;
};

const logger = new Logger("worker");
const gid = (id: string) => `gid://shopify/Order/${id}`;
const codeOf = (error: unknown) =>
  error instanceof ShopifyError
    ? `shopify_${error.kind}_${error.status ?? 0}`
    : (pgCode(error) ?? (error instanceof ApiError ? error.code : "unknown"));

/**
 * XC8 (PRO-08): the passes of the Shopify app, with no transaction open during a call. One pass claims what is due and starts it; a
 * shop never holds more than 3 of the 12 places, so one slow shop delays nobody else.
 *
 * - Sends: queued orders are read at Shopify and made as deliveries. The request is saved, then marked `sent`, BEFORE the call, and
 *   sent again unchanged until it is answered.
 * - The hourly look: Shopify can miss an event. It lists what changed since, so a missed payment is found too.
 * - The statuses back: a fulfillment with our tracking number, then its events.
 *
 * The log holds counts, codes and row ids: never a body, a token, a name or an address.
 */
export function shopifyRunner(d: ShopifyWorkerDeps) {
  const now = d.now ?? (() => new Date());
  const warn = d.warn ?? ((line: string) => logger.warn(line));
  const repo = new ShopifyRepo(d.app);
  const busy = new Map<string, number>();
  const flying = new Set<Promise<void>>();

  const room = () => IN_FLIGHT - flying.size;
  const taken = () => ({ shops: [...busy.keys()], counts: [...busy.values()] });
  const start = (shop: string, row: string, job: string, work: () => Promise<void>) => {
    busy.set(shop, (busy.get(shop) ?? 0) + 1);
    const run = work()
      .catch((error: unknown) => {
        warn(JSON.stringify({ event: "worker_row_error", job, row, code: codeOf(error) }));
        if (!(error instanceof ShopifyError)) recordJobError(error, job);
      })
      .finally(() => {
        flying.delete(run);
        const left = busy.get(shop)! - 1;
        if (left > 0) busy.set(shop, left);
        else busy.delete(shop);
      });
    flying.add(run);
  };

  // ---- sends --------------------------------------------------------------------------------------------------------------------------
  const claimSends = (stamp: string) =>
    d.worker.withWorker(async (tx) => {
      const busyNow = taken();
      const r = await tx.execute(sql`
        with ranked as (
          select id, shop, next_attempt_at, created_at,
                 row_number() over (partition by shop order by next_attempt_at, created_at, id) as turn
            from core.shopify_orders where state = 'queued' and next_attempt_at <= ${stamp}::timestamptz),
        due as (
          select o.id from core.shopify_orders o join ranked r on r.id = o.id
            left join unnest(${sql.param(busyNow.shops)}::text[], ${sql.param(busyNow.counts)}::int[]) as b(shop, n) on b.shop = r.shop
           where r.turn <= ${PER_SHOP}::int - coalesce(b.n, 0) and o.state = 'queued' and o.next_attempt_at <= ${stamp}::timestamptz
           order by r.turn, r.next_attempt_at, r.created_at
           limit ${room()} for update of o skip locked)
        update core.shopify_orders o
           set attempts = o.attempts + 1,
               next_attempt_at = ${stamp}::timestamptz
                 + make_interval(secs => coalesce((${sql.param(DELAYS_S)}::int[])[o.attempts + 1], ${STEADY_S}))
          from due where o.id = due.id
        returning o.*`);
      return r.rows as unknown as OrderRow[];
    });

  /** Writes a claimed row, only if nothing moved it meanwhile. */
  const write = async (row: OrderRow, set: ReturnType<typeof sql>, and = sql`true`) => {
    const r = await d.worker.withWorker((tx) =>
      tx.execute(sql`
        update core.shopify_orders set ${set}
         where id = ${row.id}::uuid and state = 'queued' and attempts = ${row.attempts} and ${and} returning id`),
    );
    return r.rows.length > 0;
  };

  /** Stops the row. A shop's cancel wins over another reason; `unknown` keeps its request while it can still be sent unchanged. */
  const stop = async (
    row: OrderRow,
    state: "refused" | "skipped" | "waiting",
    reason: string,
    name = row.name,
  ) => {
    const stamp = now().toISOString();
    const keep =
      reason === "unknown" && row.request !== null && now().getTime() - row.request.at < GIVE_UP_MS;
    await write(
      row,
      sql`state = case when canceled_in_shop and ${reason} <> 'unknown' then 'skipped' else ${state} end,
          reason = case when canceled_in_shop and ${reason} <> 'unknown' then 'canceledInShop' else ${reason} end,
          request = case when ${keep}::boolean then request else null end, name = ${name}, changed_at = ${stamp}::timestamptz`,
    );
  };
  /** `known`: the call this try found on the row. Two tries of one order (disconnected and sent again meanwhile) never both leave. */
  const save = (row: OrderRow, request: Request, name: string, known: string | undefined) =>
    write(
      row,
      sql`request = ${JSON.stringify(request)}::jsonb, name = ${name}`,
      sql`coalesce(request ->> 'call', '') = ${known ?? ""}`,
    );

  const send = async (row: OrderRow): Promise<void> => {
    const at = now();
    let request = row.request;
    const doubt = () => request?.sent === true;
    const gone = (reason: string) => stop(row, "refused", doubt() ? "unknown" : reason);

    if (row.attempts > MAX_SENDS) return gone("interrupted");
    const actor = await repo.actor(row.shop, at);
    if (!actor) return gone("notConnected");
    const shop = await repo.shop(row.shop);
    if (!shop?.settings) return gone("notReady");
    if (row.canceled_in_shop)
      return doubt() ? gone("unknown") : stop(row, "skipped", "canceledInShop");
    // A request made for another company or environment, or too old to be remembered: never sent again as it is.
    if (
      request &&
      (request.company_id !== actor.company_id ||
        request.mode !== actor.mode ||
        at.getTime() - request.at >= GIVE_UP_MS)
    ) {
      if (request.sent) return gone("unknown");
      request = null;
    }
    let name = row.name;
    if (!request) {
      let order: ShopifyOrderData | null;
      try {
        order = (
          await d.client.graphql<{ order: ShopifyOrderData | null }>(row.shop, ORDER_QUERY, {
            id: gid(row.shopify_id),
          })
        ).order;
      } catch (error) {
        if (error instanceof ShopifyError && error.kind === "access")
          return stop(row, "refused", "shopifyAccess");
        throw error;
      }
      if (order) name = cleanFreeText(order.name.replaceAll("\0", "")); // SEC8
      const decision = decide(order, {
        settings: shop.settings,
        asked: row.asked,
        city: row.city,
        now: at.getTime(),
      });
      if (decision.kind === "later") return;
      if (decision.kind !== "send") return stop(row, decision.kind, decision.reason, name);
      request = {
        body: decision.body,
        call: randomUUID(),
        company_id: actor.company_id,
        mode: actor.mode,
        sent: false,
        at: at.getTime(),
      };
      if (!(await save(row, request, name, row.request?.call))) return;
    }
    const before = request;
    request = { ...request, sent: true };
    if (!(await save(row, request, name, before.call))) return;

    let made: PartnerOrderOut;
    try {
      made = await d.partner.create(
        merchantOf(actor, request.mode),
        request.body,
        `shopify:${row.shop}:${request.call}`,
      );
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      if (error.status === 429) {
        // Nothing was read: this try leaves no doubt of its own and does not count.
        const wait = (error.retryAfterSeconds ?? 60) * 1000;
        await write(
          row,
          sql`request = ${JSON.stringify(before)}::jsonb, attempts = attempts - 1,
              next_attempt_at = ${new Date(now().getTime() + wait).toISOString()}::timestamptz`,
        );
        return;
      }
      if (error.status !== 400 && error.status !== 422) throw error;
      // The service looks for an order already made with this call before it checks anything: a refusal means none was made.
      const field = error.fields[0];
      const reason = field ? `${field.name}:${field.reason}` : "body:invalid";
      request = null;
      if (
        reason === "pickup.start_at:slotInvalid" &&
        Date.parse(before.body.pickup.end_at) <= now().getTime()
      ) {
        await write(
          row,
          sql`request = null, next_attempt_at = ${now().toISOString()}::timestamptz`,
        );
        return;
      }
      return stop(row, "refused", reason, name);
    }
    const stamp = now().toISOString();
    // A delivery exists: it is recorded whatever happened to the row meanwhile (disconnect, redact), unless another call replaced this one.
    await d.worker.withWorker((tx) =>
      tx.execute(sql`
        update core.shopify_orders set state = 'sent', reason = null, order_id = ${made.id}::uuid, mode = ${before.mode},
          tracking_number = ${made.tracking_number}, sent_at = ${stamp}::timestamptz, request = null, changed_at = ${stamp}::timestamptz
         where id = ${row.id}::uuid and state <> 'sent' and coalesce(request ->> 'call', ${before.call}) = ${before.call}`),
    );
  };

  /** A request that is too old to be sent again unchanged serves nobody: its personal data goes. */
  const forget = (at: Date) =>
    d.worker.withWorker((tx) =>
      tx.execute(sql`
        update core.shopify_orders set request = null
         where request is not null and state <> 'queued' and (request ->> 'at')::bigint <= ${at.getTime() - GIVE_UP_MS}::bigint`),
    );

  // ---- the hourly look --------------------------------------------------------------------------------------------------------------
  const claimLooks = (stamp: string, next: string) =>
    d.worker.withWorker(async (tx) => {
      const r = await tx.execute(sql`
        with due as (
          select shop from core.shopify_shops
           where connected_at is not null and (next_look_at is null or next_look_at <= ${stamp}::timestamptz)
             and shop <> all(${sql.param([...busy.keys()])}::text[])
           order by next_look_at nulls first limit ${room()} for update skip locked)
        update core.shopify_shops s set next_look_at = ${next}::timestamptz from due where s.shop = due.shop
        returning s.shop, s.connected_at, s.looked_at`);
      return r.rows as unknown as Look[];
    });

  const look = async (shop: Look): Promise<void> => {
    const at = now();
    if (!(await repo.actor(shop.shop, at))) return;
    const since = Math.max(
      new Date(shop.connected_at).getTime(),
      shop.looked_at ? new Date(shop.looked_at).getTime() - 3_600_000 : 0,
    );
    const query = `created_at:>='${new Date(shop.connected_at).toISOString()}' AND updated_at:>='${new Date(since).toISOString()}' AND status:open AND fulfillment_status:unfulfilled`;
    let after: string | null = null;
    // How far it read: everything, or up to the last order seen when it stops before the end.
    let read: string | null = null;
    for (let page = 0; page < LOOK_PAGES && !stopped; page++) {
      type Page = {
        orders: {
          nodes: { legacyResourceId: string; updatedAt: string }[];
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
        };
      };
      const { orders }: Page = await d.client.graphql<Page>(shop.shop, NEW_ORDERS_QUERY, {
        query,
        after,
      });
      const ids = orders.nodes
        .map((n) => String(n.legacyResourceId))
        .filter((id) => /^\d+$/.test(id));
      if (ids.length > 0) {
        const stamp = at.toISOString();
        await d.worker.withWorker((tx) =>
          tx.execute(sql`
            insert into core.shopify_orders (shop, shopify_id, state, next_attempt_at, created_at, changed_at)
              select ${shop.shop}, id, 'queued', ${stamp}::timestamptz, ${stamp}::timestamptz, ${stamp}::timestamptz
                from unnest(${sql.param(ids)}::bigint[]) as id
            on conflict (shop, shopify_id) do update
              set state = 'queued', reason = null, attempts = 0, next_attempt_at = excluded.next_attempt_at, changed_at = excluded.changed_at
              where shopify_orders.state = 'waiting' and shopify_orders.reason = 'notPaid'`),
        );
      }
      if (!orders.pageInfo.hasNextPage) {
        read = at.toISOString();
        break;
      }
      // Not at the end: the next look starts at the last order seen, so what it takes off (an hour) is added here.
      const last = orders.nodes.at(-1)?.updatedAt;
      if (last) read = new Date(Date.parse(last) + 3_600_000).toISOString();
      after = orders.pageInfo.endCursor;
    }
    if (read === null) return;
    await d.worker.withWorker((tx) =>
      tx.execute(
        sql`update core.shopify_shops set looked_at = ${read}::timestamptz where shop = ${shop.shop}`,
      ),
    );
  };

  // ---- the statuses back ------------------------------------------------------------------------------------------------------------
  const claimPushes = (stamp: string) =>
    d.worker.withWorker(async (tx) => {
      // What Shopify has no word for is only noted.
      await tx.execute(sql`
        update core.shopify_orders s set pushed_status = o.status::text, push_attempts = 0, push_next_at = null, push_error = null
          from core.orders o
         where o.id = s.order_id and s.state = 'sent' and s.mode = 'live' and o.status::text = any(${sql.param(SILENT)}::text[])
           and ${FOLLOWED} and s.pushed_status is distinct from o.status::text`);
      if (room() <= 0) return [];
      const busyNow = taken();
      const told = Object.keys(EVENTS);
      const r = await tx.execute(sql`
        with ranked as (
          select s.id, s.shop, row_number() over (partition by s.shop order by s.push_next_at nulls first, s.id) as turn
            from core.shopify_orders s
            join core.orders o on o.id = s.order_id
            join core.shopify_shops h on h.shop = s.shop and h.connected_at is not null
           where s.state = 'sent' and s.mode = 'live' and o.status::text = any(${sql.param(told)}::text[])
             and ${FOLLOWED} and s.pushed_status is distinct from o.status::text
             and (s.push_next_at is null or s.push_next_at <= ${stamp}::timestamptz)),
        due as (
          select s.id from core.shopify_orders s join ranked r on r.id = s.id
            left join unnest(${sql.param(busyNow.shops)}::text[], ${sql.param(busyNow.counts)}::int[]) as b(shop, n) on b.shop = r.shop
           where r.turn <= ${PER_SHOP}::int - coalesce(b.n, 0)
             and (s.push_next_at is null or s.push_next_at <= ${stamp}::timestamptz)
           order by r.turn, s.id
           limit ${room()} for update of s skip locked)
        update core.shopify_orders s
           -- the tries are those of one status: a new one starts over
           set push_attempts = case when s.push_error like o.status::text || ':%' then s.push_attempts + 1 else 1 end,
               push_error = o.status::text || ':',
               push_next_at = ${stamp}::timestamptz
                 + make_interval(secs => coalesce((${sql.param(DELAYS_S)}::int[])[
                     case when s.push_error like o.status::text || ':%' then s.push_attempts + 1 else 1 end], ${STEADY_S}))
          from due, core.orders o
         where s.id = due.id and o.id = s.order_id
        returning s.id, s.shop, s.shopify_id, s.order_id, s.tracking_number, o.status::text as status, s.push_attempts as attempts,
          (select max(e.occurred_at)::text from core.status_events e
            where e.order_id = s.order_id and e.subject_type = 'order' and e.to_status::text = o.status::text) as happened_at`);
      return r.rows as unknown as Push[];
    });

  const pushed = (row: Push, error: string | null) =>
    d.worker.withWorker((tx) =>
      tx.execute(sql`
        update core.shopify_orders set pushed_status = ${row.status}, push_attempts = 0, push_next_at = null, push_error = ${error},
          changed_at = ${now().toISOString()}::timestamptz
         where id = ${row.id}::uuid and state = 'sent' and order_id = ${row.order_id}::uuid`),
    );

  const tell = async (row: Push, actor: ShopActor, notify: boolean): Promise<string | null> => {
    const read = async () =>
      (
        await d.client.graphql<FulfillmentData>(row.shop, FULFILLMENT_QUERY, {
          id: gid(row.shopify_id),
        })
      ).order;
    const oursIn = (order: NonNullable<FulfillmentData["order"]>) =>
      order.fulfillments.filter(
        (f) =>
          f.status !== "CANCELLED" && f.trackingInfo.some((t) => t.number === row.tracking_number),
      );
    let order = await read();
    if (!order) return "notFound";
    // Read first: a crash after the call must not make a second fulfillment. A retry also completes another location.
    if (oursIn(order).length === 0 || row.attempts > 1) {
      const byLocation = new Map<string, string[]>();
      for (const part of order.fulfillmentOrders.nodes) {
        if (part.status !== "OPEN" && part.status !== "IN_PROGRESS") continue;
        if (part.deliveryMethod && !DELIVERED_BY_US.has(part.deliveryMethod.methodType)) continue;
        if (!part.supportedActions.some((a) => a.action === "CREATE_FULFILLMENT")) continue;
        const location = part.assignedLocation.location?.id ?? part.id;
        byLocation.set(location, [...(byLocation.get(location) ?? []), part.id]);
      }
      for (const parts of byLocation.values())
        await d.client.graphql(row.shop, CREATE_FULFILLMENT, {
          fulfillment: {
            lineItemsByFulfillmentOrder: parts.map((id) => ({ fulfillmentOrderId: id })),
            trackingInfo: {
              company: BRAND.name,
              number: row.tracking_number,
              ...(d.webUrl ? { url: `${d.webUrl}/fr/suivi?n=${row.tracking_number}` } : {}),
            },
            notifyCustomer: notify,
          },
        });
      if (byLocation.size > 0) order = await read();
      if (!order) return "notFound";
    }
    const ours = oursIn(order);
    // The merchant fulfilled it by hand: nothing to tell.
    if (ours.length === 0) return "alreadyFulfilled";
    const status = EVENTS[row.status]!;
    for (const fulfillment of ours) {
      if (fulfillment.events.nodes.some((e) => e.status === status)) continue;
      await d.client.graphql(row.shop, CREATE_EVENT, {
        fulfillmentEvent: {
          fulfillmentId: fulfillment.id,
          status,
          ...(row.happened_at ? { happenedAt: new Date(row.happened_at).toISOString() } : {}),
        },
      });
    }
    return null;
  };

  const push = async (row: Push): Promise<void> => {
    if (row.attempts > MAX_PUSHES) {
      await pushed(row, "gaveUp");
      return;
    }
    const at = now();
    const actor = await repo.actor(row.shop, at);
    const shop = actor && (await repo.shop(row.shop));
    if (!actor || !shop?.settings) {
      // A revoked key: nothing leaves, and this is no try.
      await d.worker.withWorker((tx) =>
        tx.execute(sql`
          update core.shopify_orders set push_attempts = 0, push_error = null,
            push_next_at = ${new Date(at.getTime() + LOOK_EVERY_MS).toISOString()}::timestamptz
           where id = ${row.id}::uuid`),
      );
      return;
    }
    try {
      await pushed(row, await tell(row, actor, shop.settings.notify_customer));
    } catch (error) {
      if (row.attempts >= MAX_PUSHES) await pushed(row, codeOf(error));
      else
        await d.worker.withWorker((tx) =>
          tx.execute(sql`
            update core.shopify_orders set push_error = ${`${row.status}:${codeOf(error)}`}
             where id = ${row.id}::uuid`),
        );
      throw error;
    }
  };

  let stopped = false;
  return {
    /** Claims what is due and starts it. Ends when the claims do, not the calls. */
    async tick(stopping: () => boolean = () => false): Promise<void> {
      stopped = stopping();
      if (stopped || room() <= 0) return;
      const at = now();
      const stamp = at.toISOString();
      await forget(at);
      for (const row of await claimSends(stamp))
        start(row.shop, row.id, "shopify_send", () => send(row));
      if (stopping() || room() <= 0) return;
      for (const shop of await claimLooks(
        stamp,
        new Date(at.getTime() + LOOK_EVERY_MS).toISOString(),
      ))
        start(shop.shop, shop.shop, "shopify_look", () => look(shop));
      if (stopping()) return;
      for (const row of await claimPushes(stamp))
        start(row.shop, row.id, "shopify_status", () => push(row));
    },
    /** Waits for what is in progress; a long look ends after its page. */
    async idle(): Promise<void> {
      await Promise.all(flying);
    },
    end(): void {
      stopped = true;
    },
  };
}

export type ShopifyRunner = ReturnType<typeof shopifyRunner>;

/** One pass, to the end (tests). */
export async function runShopify(runner: ShopifyRunner): Promise<void> {
  await runner.tick();
  await runner.idle();
}
