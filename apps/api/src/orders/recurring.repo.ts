import { nextRecurringDay, type AgreedPrice, type RecurringDay } from "@fastgo/domain";
import { sql, type SQL } from "drizzle-orm";
import type { components } from "@fastgo/contract";
import type { Db, Tx } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import type { OrderPlan } from "./orders.service.ts";

export type RecurringOut = components["schemas"]["RecurringOrder"];
export type PaymentMode = RecurringOut["payment_mode"];
/** The row as the job and the service decide on it. */
export type RecurringRow = {
  id: string;
  sourceOrderId: string;
  weekdays: number[];
  pickupStart: string;
  pickupEnd: string;
  paymentMode: PaymentMode;
  freightPayerAccepted: boolean;
  agreed: AgreedPrice;
  next: RecurringDay;
  stopped: boolean;
};
export type DayRow = { state: string; startAt: Date; endAt: Date; orderId: string | null };
export type NewRecurring = Omit<RecurringRow, "id" | "next" | "stopped"> & {
  next: RecurringDay;
  at: Date;
};
/** A day the worker decides with no order. */
export type NoOrder = { state: "waiting" | "missed"; reason: string };
/** CMD-11: the outbox topic of the SMS of a day with no order: ids and the pickup only. */
export const RECURRING_SMS_TOPIC = "sms.recurring";
/** The list of the contract. */
const LIST_MAX = 50;
const RECENT_DAYS = 10;

type Raw = Record<string, unknown>;
const iso = (v: unknown) => new Date(v as string | Date).toISOString();
const conflict = (name: string, reason: string) =>
  new ApiError("STATE_CONFLICT", [{ name, reason }]);

/** What a quote said, as it is compared and kept (R205). */
export const agreedOf = (
  totalMillimes: number,
  fees: OrderPlan["quote"]["announcedFees"],
): AgreedPrice => ({
  totalMillimes,
  retryFeeMillimes: fees.retry_fee_millimes,
  returnFeeMillimes: fees.return_fee_millimes,
  travelFeeMillimes: fees.travel_fee_millimes,
});

type Same = Pick<RecurringRow, "sourceOrderId" | "weekdays" | "pickupStart" | "pickupEnd">;
export type Taken = "alreadyActive" | "tooMany";

/**
 * The order of a day was not written: the recurring order stopped, or what allowed it changed meanwhile (the day decided, the
 * person gone, another price agreed) (R202).
 */
export class RecurringGone extends Error {
  constructor(readonly why: "stopped" | "decided") {
    super(why);
  }
  toApiError(): ApiError {
    return this.why === "stopped"
      ? conflict("recurring_order", "stopped")
      : conflict("day", "notWaiting");
  }
}

const COLUMNS = sql`r.id, r.source_order_id, r.weekdays, to_char(r.pickup_start, 'HH24:MI') as pickup_start,
  to_char(r.pickup_end, 'HH24:MI') as pickup_end, r.payment_mode, r.freight_payer_accepted, r.agreed_total_millimes,
  r.agreed_retry_fee_millimes, r.agreed_return_fee_millimes, r.agreed_travel_fee_millimes, r.next_day::text as next_day, r.next_start_at,
  (r.next_day + r.pickup_end) at time zone 'Africa/Tunis' as next_end_at, r.created_at, r.stopped_at`;

const rowOf = (r: Raw): RecurringRow => ({
  id: r.id as string,
  sourceOrderId: r.source_order_id as string,
  weekdays: (r.weekdays as (number | string)[]).map(Number),
  pickupStart: r.pickup_start as string,
  pickupEnd: r.pickup_end as string,
  paymentMode: r.payment_mode as PaymentMode,
  freightPayerAccepted: Boolean(r.freight_payer_accepted),
  agreed: {
    totalMillimes: Number(r.agreed_total_millimes),
    retryFeeMillimes: Number(r.agreed_retry_fee_millimes),
    returnFeeMillimes: Number(r.agreed_return_fee_millimes),
    travelFeeMillimes: Number(r.agreed_travel_fee_millimes),
  },
  next: { day: r.next_day as string, startAt: iso(r.next_start_at), endAt: iso(r.next_end_at) },
  stopped: r.stopped_at !== null,
});

/** The recurring order, locked until the commit: whoever writes a day or a stop goes one at a time. */
async function locked(tx: Tx, id: string): Promise<RecurringRow> {
  const r = (
    await tx.execute(
      sql`select ${COLUMNS} from core.recurring_orders r where r.id = ${id}::uuid for update`,
    )
  ).rows[0] as Raw | undefined;
  if (!r) throw new ApiError("NOT_FOUND");
  return rowOf(r);
}

async function dayOf(tx: Tx, id: string, day: string): Promise<DayRow | null> {
  const d = (
    await tx.execute(
      sql`select state, start_at, end_at, order_id from core.recurring_order_days
           where recurring_order_id = ${id}::uuid and day = ${day}::date`,
    )
  ).rows[0] as Raw | undefined;
  return d
    ? {
        state: d.state as string,
        startAt: new Date(d.start_at as string | Date),
        endAt: new Date(d.end_at as string | Date),
        orderId: d.order_id as string | null,
      }
    : null;
}

/** Moves `next_day` to the first day after `afterMs`. */
async function advance(tx: Tx, r: RecurringRow, afterMs: number): Promise<void> {
  const next = nextRecurringDay(r, afterMs);
  await tx.execute(
    sql`update core.recurring_orders set next_day = ${next.day}::date, next_start_at = ${next.startAt}::timestamptz
         where id = ${r.id}::uuid`,
  );
}

async function insertDay(
  tx: Tx,
  id: string,
  d: RecurringDay,
  state: string,
  reason: string | null,
  orderId: string | null,
  at: Date,
): Promise<void> {
  await tx.execute(
    sql`insert into core.recurring_order_days (recurring_order_id, day, start_at, end_at, state, reason, order_id, created_at, decided_at)
          values (${id}::uuid, ${d.day}::date, ${d.startAt}::timestamptz, ${d.endAt}::timestamptz, ${state}, ${reason}, ${orderId}::uuid,
                  ${at.toISOString()}::timestamptz, ${state === "waiting" ? null : at.toISOString()}::timestamptz)`,
  );
}

/**
 * The first step of the insert of an order made for a day (`OrdersRepo.insertIn`): the lock and the check. A stopped one, or a day
 * decided meanwhile, refuses the insert, so a stop or a skip that committed first wins.
 */
export async function claimRecurringDay(tx: Tx, plan: OrderPlan): Promise<RecurringRow> {
  const claim = plan.recurring!;
  const { at } = plan;
  const r = await locked(tx, claim.id);
  if (r.stopped) throw new RecurringGone("stopped");
  const row = await dayOf(tx, claim.id, claim.day);
  const open = claim.agree
    ? row?.state === "waiting" && row.startAt > at
    : !row && r.next.day === claim.day;
  if (!open) throw new RecurringGone("decided");
  // The worker's: nobody is at the screen, so what it decided on is checked again under the lock. The next pass decides.
  if (!claim.agree && !(await stillAgreed(tx, claim.id, plan))) throw new RecurringGone("decided");
  return r;
}

/**
 * The actor is still who agreed, still active (for a company: still a member of it, and it is not closed), and the quote still says
 * what is agreed.
 */
async function stillAgreed(tx: Tx, id: string, plan: OrderPlan): Promise<boolean> {
  const { actor, quote } = plan;
  const company = actor.role === "merchant" ? actor.accountId : null;
  const fees = agreedOf(quote.totalMillimes, quote.announcedFees);
  const found = await tx.execute(
    sql`select 1 from core.recurring_orders r
          join core.accounts a on a.id = r.agreed_by and a.status = 'active'
         where r.id = ${id}::uuid and a.id = ${actor.userId}::uuid
           and r.agreed_total_millimes = ${fees.totalMillimes}
           and r.agreed_retry_fee_millimes = ${fees.retryFeeMillimes}
           and r.agreed_return_fee_millimes = ${fees.returnFeeMillimes}
           and r.agreed_travel_fee_millimes = ${fees.travelFeeMillimes}
           and (r.owner_company_id is null or exists (
                 select 1 from core.company_members m join core.companies c on c.id = m.company_id
                  where m.company_id = ${company}::uuid and m.account_id = a.id and m.removed_at is null
                    and a.role = 'merchant' and c.status = 'active'))`,
  );
  return found.rows.length > 0;
}

/** The last step, in the same transaction: the day is `ordered`, and the worker's next day moves, or the customer's yes is kept. */
export async function settleRecurringDay(
  tx: Tx,
  plan: OrderPlan,
  r: RecurringRow,
  orderId: string,
): Promise<void> {
  const { day, agree } = plan.recurring!;
  const { quote, actor, at } = plan;
  if (!agree) {
    await insertDay(tx, r.id, r.next, "ordered", null, orderId, at);
    await advance(tx, r, Date.parse(r.next.startAt));
    return;
  }
  await tx.execute(
    sql`update core.recurring_order_days set state = 'ordered', reason = null, order_id = ${orderId}::uuid,
               decided_at = ${at.toISOString()}::timestamptz
         where recurring_order_id = ${r.id}::uuid and day = ${day}::date`,
  );
  // R205: what was said yes to is the price of the next days.
  const fees = quote.announcedFees;
  await tx.execute(
    sql`update core.recurring_orders set agreed_total_millimes = ${quote.totalMillimes},
               agreed_retry_fee_millimes = ${fees.retry_fee_millimes}, agreed_return_fee_millimes = ${fees.return_fee_millimes},
               agreed_travel_fee_millimes = ${fees.travel_fee_millimes}, agreed_by = ${actor.userId}::uuid,
               agreed_at = ${at.toISOString()}::timestamptz
         where id = ${r.id}::uuid`,
  );
}

const ownerOf = (actor: Actor) =>
  actor.role === "merchant"
    ? { account: null, company: actor.accountId }
    : { account: actor.userId, company: null };

/**
 * CMD-11: the reads and writes of the recurring orders, under the actor: the RLS shows an owner only their own, and the DR03 staff roles
 * all of them, to read (0193).
 */
export class RecurringRepo {
  constructor(private readonly db: Db) {}

  row(actor: Actor, id: string): Promise<RecurringRow | null> {
    return this.db.withActor(actor, async (tx) => {
      const r = (
        await tx.execute(
          sql`select ${COLUMNS} from core.recurring_orders r where r.id = ${id}::uuid`,
        )
      ).rows[0] as Raw | undefined;
      return r ? rowOf(r) : null;
    });
  }

  day(actor: Actor, id: string, day: string): Promise<DayRow | null> {
    return this.db.withActor(actor, (tx) => dayOf(tx, id, day));
  }

  /** `record`: the customer a staff role asks about (a private account or a company). An owner names none. */
  list(actor: Actor, at: Date, record?: string): Promise<RecurringOut[]> {
    const where =
      record === undefined
        ? sql`true`
        : sql`(r.owner_account_id = ${record}::uuid or r.owner_company_id = ${record}::uuid)`;
    return this.db.withActor(actor, (tx) => views(tx, at, where));
  }

  async view(actor: Actor, id: string, at: Date): Promise<RecurringOut> {
    const found = await this.db.withActor(actor, (tx) => views(tx, at, sql`r.id = ${id}::uuid`));
    if (!found[0]) throw new ApiError("NOT_FOUND");
    return found[0];
  }

  /** Why the owner cannot have this one as well, or null. */
  taken(actor: Actor, n: Same, max: number): Promise<Taken | null> {
    return this.db.withActor(actor, (tx) => taken(tx, actor, n, max));
  }

  /** The new one, or why not: looked at under a lock of the owner, so two calls cannot both pass. */
  insert(actor: Actor, n: NewRecurring, max: number): Promise<{ id: string } | { refused: Taken }> {
    const owner = ownerOf(actor);
    return this.db.withActor(actor, async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`recurring:${owner.company ?? owner.account}`}, 0))`,
      );
      const refused = await taken(tx, actor, n, max);
      if (refused) return { refused };
      const r = await tx.execute(
        sql`insert into core.recurring_orders (owner_account_id, owner_company_id, source_order_id, weekdays, pickup_start, pickup_end,
                  payment_mode, freight_payer_accepted, agreed_total_millimes, agreed_retry_fee_millimes, agreed_return_fee_millimes,
                  agreed_travel_fee_millimes, agreed_by, agreed_at, next_day, next_start_at, created_at)
              values (${owner.account}::uuid, ${owner.company}::uuid, ${n.sourceOrderId}::uuid, ${daysOf(n.weekdays)}, ${n.pickupStart}::time,
                  ${n.pickupEnd}::time, ${n.paymentMode}, ${n.freightPayerAccepted}, ${n.agreed.totalMillimes}, ${n.agreed.retryFeeMillimes},
                  ${n.agreed.returnFeeMillimes}, ${n.agreed.travelFeeMillimes}, ${actor.userId}::uuid, ${n.at.toISOString()}::timestamptz,
                  ${n.next.day}::date, ${n.next.startAt}::timestamptz, ${n.at.toISOString()}::timestamptz)
              returning id`,
      );
      return { id: (r.rows[0] as Raw).id as string };
    });
  }

  /** For good; one already stopped keeps its date. */
  async stop(actor: Actor, id: string, at: Date): Promise<void> {
    await this.db.withActor(actor, async (tx) => {
      if ((await locked(tx, id)).stopped) return;
      await tx.execute(
        sql`update core.recurring_orders set stopped_at = ${at.toISOString()}::timestamptz where id = ${id}::uuid`,
      );
    });
  }

  /** The next day or a waiting one; one already skipped is left as it is. */
  async skip(actor: Actor, id: string, day: string, at: Date): Promise<void> {
    await this.db.withActor(actor, async (tx) => {
      const r = await locked(tx, id);
      const row = await dayOf(tx, id, day);
      if (row?.state === "skipped") return;
      if (r.stopped) throw conflict("recurring_order", "stopped");
      if (!row && day !== r.next.day) throw new ApiError("NOT_FOUND");
      const startAt = row ? row.startAt : new Date(r.next.startAt);
      if ((row && row.state !== "waiting") || startAt <= at) throw conflict("day", "notWaiting");
      if (row) {
        await tx.execute(
          sql`update core.recurring_order_days set state = 'skipped', reason = null, decided_at = ${at.toISOString()}::timestamptz
               where recurring_order_id = ${id}::uuid and day = ${day}::date`,
        );
        return;
      }
      await insertDay(tx, id, r.next, "skipped", null, null, at);
      await advance(tx, r, startAt.getTime());
    });
  }

  /**
   * The worker's: the next day gets no order. ONE transaction with the move of `next_day` and the SMS. Nothing when it was stopped or
   * that day decided meanwhile.
   */
  async recordNoOrder(
    actor: Actor,
    id: string,
    day: string,
    none: NoOrder,
    at: Date,
  ): Promise<void> {
    await this.db.withActor(actor, async (tx) => {
      const r = await locked(tx, id);
      if (r.stopped || r.next.day !== day || (await dayOf(tx, id, day))) return;
      await insertDay(tx, id, r.next, none.state, none.reason, null, at);
      // missed: the next one still to come
      await advance(tx, r, Math.max(Date.parse(r.next.startAt), at.getTime()));
      const payload = {
        template: "recurring",
        recurring_order_id: id,
        day,
        start_at: r.next.startAt,
        kind: none.reason === "priceChanged" ? "price" : "failed",
      };
      await tx.execute(
        sql`insert into core.outbox (topic, payload) values (${RECURRING_SMS_TOPIC}, ${JSON.stringify(payload)}::jsonb)`,
      );
    });
  }
}

const daysOf = (weekdays: number[]) =>
  sql`array[${sql.join(
    weekdays.map((d) => sql`${d}::smallint`),
    sql`, `,
  )}]`;

/** One live one per owner, source order, weekdays and window (the index `recurring_orders_same` too), and `max` live ones at most. */
async function taken(tx: Tx, actor: Actor, n: Same, max: number): Promise<Taken | null> {
  const owner = ownerOf(actor);
  const r = await tx.execute(
    sql`select count(*)::int as n,
               count(*) filter (where source_order_id = ${n.sourceOrderId}::uuid and weekdays = ${daysOf(n.weekdays)}
                 and pickup_start = ${n.pickupStart}::time and pickup_end = ${n.pickupEnd}::time)::int as same
          from core.recurring_orders
         where stopped_at is null and (owner_account_id = ${owner.account}::uuid or owner_company_id = ${owner.company}::uuid)`,
  );
  const found = r.rows[0] as Raw;
  if (Number(found.same) > 0) return "alreadyActive";
  return Number(found.n) >= max ? "tooMany" : null;
}

/** The recurring orders as the contract shows them: the live ones first, their days read at once. */
async function views(tx: Tx, at: Date, where: SQL): Promise<RecurringOut[]> {
  const rows = (
    await tx.execute(
      sql`select ${COLUMNS}, o.tracking_number, o.service, rc.name as recipient_name
            from core.recurring_orders r
            join core.orders o on o.id = r.source_order_id
            left join core.recipients rc on rc.id = o.recipient_id
           where ${where}
           order by r.stopped_at is not null, r.created_at desc, r.id desc limit ${LIST_MAX}`,
    )
  ).rows as Raw[];
  if (rows.length === 0) return [];
  const ids = sql.join(
    rows.map((r) => sql`${r.id as string}::uuid`),
    sql`, `,
  );
  const days = (
    await tx.execute(
      sql`select d.*, o.tracking_number from (
            select recurring_order_id, day, day::text as day_text, start_at, end_at, state, reason, order_id,
                   row_number() over (partition by recurring_order_id order by day desc) as n
              from core.recurring_order_days where recurring_order_id in (${ids})) d
            left join core.orders o on o.id = d.order_id
           where d.n <= ${RECENT_DAYS} or (d.state = 'waiting' and d.start_at > ${at.toISOString()}::timestamptz)
           order by d.day desc`,
    )
  ).rows as Raw[];
  return rows.map((raw) => {
    const r = rowOf(raw);
    const mine = days.filter((d) => d.recurring_order_id === r.id);
    const open = (d: Raw) => d.state === "waiting" && new Date(d.start_at as string | Date) > at;
    return {
      id: r.id,
      source_order_id: r.sourceOrderId,
      tracking_number: raw.tracking_number as string,
      recipient_name: (raw.recipient_name as string | null) ?? "",
      weekdays: r.weekdays,
      pickup_start: r.pickupStart,
      pickup_end: r.pickupEnd,
      service: raw.service as RecurringOut["service"],
      payment_mode: r.paymentMode,
      agreed_total_millimes: r.agreed.totalMillimes,
      agreed_fees: {
        retry_fee_millimes: r.agreed.retryFeeMillimes,
        return_fee_millimes: r.agreed.returnFeeMillimes,
        travel_fee_millimes: r.agreed.travelFeeMillimes,
      },
      next_day: r.stopped
        ? null
        : { day: r.next.day, start_at: r.next.startAt, end_at: r.next.endAt },
      waiting: r.stopped
        ? []
        : mine
            .filter(open)
            .reverse()
            .map((d) => ({
              day: d.day_text as string,
              start_at: iso(d.start_at),
              end_at: iso(d.end_at),
              reason: d.reason as string,
            })),
      recent_days: mine
        .filter((d) => Number(d.n) <= RECENT_DAYS)
        .map((d) => {
          // a day still to come when it was stopped: nobody can answer it any more
          const dropped =
            d.state === "waiting" &&
            raw.stopped_at !== null &&
            new Date(d.start_at as string | Date) > new Date(raw.stopped_at as string | Date);
          // a day nobody answered is missed once its pickup started (no job)
          const state = dropped
            ? "skipped"
            : d.state === "waiting" && !open(d)
              ? "missed"
              : d.state;
          return {
            day: d.day_text as string,
            start_at: iso(d.start_at),
            state: state as RecurringOut["recent_days"][number]["state"],
            reason: dropped ? null : (d.reason as string | null),
            order_id: d.order_id as string | null,
            tracking_number: (d.tracking_number as string | null) ?? null,
          };
        }),
      created_at: iso(raw.created_at),
      stopped_at: raw.stopped_at === null ? null : iso(raw.stopped_at),
    };
  });
}
