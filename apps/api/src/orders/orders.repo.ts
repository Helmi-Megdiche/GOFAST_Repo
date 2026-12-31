import { Logger } from "@nestjs/common";
import {
  cancelFeeOf,
  cancelOption,
  cashOrderBlocked,
  FINAL_ORDER_STATES,
  isStorableTimestamp,
  MISSION_ACTIVE,
  autoConfirmBlocks,
  holdReasonsOf,
  type HoldReason,
  normalizePhone,
  weightToleranceG,
} from "@fastgo/domain";
import type { NewAccountFacts } from "@fastgo/domain";
import { PROVISIONAL } from "../provisional.ts";
import { sql, type SQL } from "drizzle-orm";
import { toleranceRuleOf } from "../dispatch/weight-price.ts";
import type { Db, DeadlockRetryOp, Tx } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { pgCode, pgHint } from "../db/retry.ts";
import { PricingRepo } from "../pricing/pricing.repo.ts";
import { pointOf } from "../me/me.repo.ts";
import type {
  EditPricing,
  PricingService,
  ReadQuote,
  Settings,
} from "../pricing/pricing.service.ts";
import { CONFIRM_ROLES, eventActorOf, isStaffRole } from "./staff-search.ts";
import type { CopySource } from "./order-copy.ts";
import {
  type CustomerOwner,
  type AccountRow,
  type CancelDecision,
  type CancelResultOut,
  type WeightPriceAnswerIn,
  type WeightPriceOut,
  type EditPlan,
  type EditCredit,
  type EditStored,
  type EditWrite,
  type GuestPlan,
  type ListQuery,
  newAccountRefusal,
  type NewAccountWho,
  type CreditRefusal,
  type LockedOrder,
  type OrderListOut,
  type OrderDetailOut,
  type OrderEditOut,
  type OrderOut,
  type OrderPlan,
  type OrdersPort,
  type PhoneCustomer,
  ScopeTaken,
  type RecipientDriverOut,
  type RecipientLinkRaw,
  type RecipientLinkWrite,
  type TrackingOut,
} from "./orders.service.ts";
import { claimRecurringDay, settleRecurringDay } from "./recurring.repo.ts";
import { TIMED_CURSOR } from "../http/cursor.ts";
import { ORDER_EMAIL_TOPIC } from "./order-email.ts";
import { ORDER_SMS_TOPIC } from "./order-sms.ts";

type Raw = Record<string, unknown>;
const int = (v: unknown): number => Number(v);
const iso = (v: unknown): string => new Date(v as string | Date).toISOString();

/** The constraint a unique_violation names (the driver wraps the pg error in `cause`). */
const constraintOf = (error: unknown): string | undefined => {
  const e = error as {
    code?: string;
    constraint?: string;
    cause?: { code?: string; constraint?: string };
  };
  const code = e.cause?.code ?? e.code;
  return code === "23505" ? (e.cause?.constraint ?? e.constraint ?? "") : undefined;
};

/**
 * A CHECK violation (23514) on the order row. The service refuses a bad slot first (R503), so no request reaches this: if one does, a
 * rule is missing in the service. It is a logged 500 (the constraint name only, no data), never a 4xx and never silent.
 */
const checkViolationOf = (error: unknown): string | undefined => {
  const e = error as {
    code?: string;
    constraint?: string;
    cause?: { code?: string; constraint?: string };
  };
  return (e.cause?.code ?? e.code) === "23514"
    ? (e.cause?.constraint ?? e.constraint ?? "")
    : undefined;
};

/** What a definer raises, as the API's own error: not found, not allowed, a lost race or a deadlock the database broke (a retry would do). */
export const definerErrorOf = (error: unknown): ApiError | undefined => {
  const e = error as { code?: string; cause?: { code?: string } };
  const code = e.cause?.code ?? e.code;
  if (code === "P0002") return new ApiError("NOT_FOUND");
  if (code === "42501") return new ApiError("ACCESS_DENIED");
  if (code === "40001") return new ApiError("STATE_CONFLICT");
  // #139: 40P01 (a deadlock after its one retry) and 55P03 (a lock not given in time) are NOT mapped here: they reach the
  // error filter as they are, which answers 409 `busy` AND writes the `db_busy` line with the operation (change 3).
  // cancel_order refuses a final state (a second cancel never overwrites the first): the same answer as the service's own check
  if (code === "55000")
    return new ApiError("STATE_CONFLICT", [{ name: "status", reason: "notCancellable" }]);
  // BO-04 core.edit_order: the state or the pickup missions moved after the API's own check (the same 409 as that check)
  if (code === "ED001")
    return new ApiError("STATE_CONFLICT", [{ name: "status", reason: "notEditable" }]);
  if (code === "ED002")
    return new ApiError("STATE_CONFLICT", [{ name: "status", reason: "missionOpen" }]);
  return undefined;
};

/**
 * GH-272 SUI-01: the promised time of the order, from the first `picked_up` event (the lateral join `pk` of ORDER_JOINS) and the end of the
 * delivery slot, by `core.promised_at` (0086): Express and Standard by the promise settings in force at the pickup (+12 h and the next Tunis midnight as
 * installed), scheduled the slot end, null before the anchor.
 * After a failed delivery, `core.expected_at` (0210): the window the recipient picked (R503); with none, no time is known. The customer
 * then reads null, staff keep the promise. PROVISIONAL (cahier silent).
 * `late` compares the staff's time with the API clock; the aliases are those of ORDER_JOINS.
 */
const PROMISED_AT = sql`core.promised_at(o.service, pk.at, o.delivery_slot_end)`;
const EXPECTED_AT = sql`core.expected_at(o.id, ${PROMISED_AT})`;
const STAFF_ETA_AT = sql`coalesce(${EXPECTED_AT}, ${PROMISED_AT})`;
const ETA_AT = sql`case when coalesce(core.app_role(), 'individual') in ('individual', 'merchant') then ${EXPECTED_AT} else ${STAFF_ETA_AT} end`;
/** The start of the window `eta_at` ends (0211): the one the recipient picked, or the delivery slot of a scheduled order. Null: no window. */
const SLOT_FROM = sql`case when o.service = 'scheduled' then o.delivery_slot_start end`;
const EXPECTED_FROM = sql`core.expected_from(o.id, ${SLOT_FROM})`;
const ETA_FROM = sql`case when coalesce(core.app_role(), 'individual') in ('individual', 'merchant') then ${EXPECTED_FROM} else coalesce(${EXPECTED_FROM}, ${SLOT_FROM}) end`;

const ORDER_COLUMNS = sql`o.weight_tolerance_flat_g, o.weight_tolerance_flat_up_to_g, o.weight_tolerance_percent,
  o.id, o.tracking_number, o.status, o.service, o.payment_mode, o.freight_payer, o.total_millimes, o.lines,
  o.created_at, o.canceled_at, o.cancel_fee, o.cancel_fee_millimes, o.fragile, to_char(o.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as created_cursor,
  o.sender_name, o.sender_phone, o.pickup_slot_start, o.pickup_slot_end, o.address_unconfirmed,
  o.surcharges, o.delivery_slot_start, o.delivery_slot_end,
  core.weight_price_of(o.id) as weight_price,
  (select t.code from core.promo_terms(o.promo_code_id) t) as promo_code,
  coalesce(o.departure_zone_id, pa.zone_id) as departure_zone_id, coalesce(o.arrival_zone_id, ra.zone_id) as arrival_zone_id,
  dz.name as departure_zone_name, az.name as arrival_zone_name,
  ${ETA_AT} as eta_at, ${ETA_FROM} as eta_from, pa.line as pickup_line, r.name as recipient_name, r.phone_e164 as recipient_phone, ra.line as recipient_line`;
const ORDER_JOINS = sql`
  from core.orders o
  left join core.addresses pa on pa.id = o.pickup_address_id
  left join core.recipients r on r.id = o.recipient_id
  left join core.addresses ra on ra.id = r.address_id
  left join core.zones dz on dz.id = coalesce(o.departure_zone_id, pa.zone_id)
  left join core.zones az on az.id = coalesce(o.arrival_zone_id, ra.zone_id)
  left join lateral (select min(e.occurred_at) as at from core.status_events e
                      where e.order_id = o.id and e.subject_type = 'order' and e.to_status = 'picked_up') pk on true`;

const inList = (values: readonly string[]): SQL =>
  sql.join(
    values.map((v) => sql`${v}`),
    sql`, `,
  );
/** `core.missions` rows that count as running (`MISSION_ACTIVE` of the domain: proposed, accepted, arrived). */
const ACTIVE_MISSION = sql`m.status in (${inList(MISSION_ACTIVE)})`;

/** BO-03 (GH-221): the staff filters of the list, as SQL. Every value is a bound parameter; the aliases are those of ORDER_JOINS. */
function staffConditions(f: NonNullable<ListQuery["staff"]>): SQL[] {
  const conds: SQL[] = [];
  const s = f.search;
  if (s) {
    const any: SQL[] = [];
    if (s.phone) any.push(sql`o.sender_phone = ${s.phone}`, sql`r.phone_e164 = ${s.phone}`);
    if (s.trackingPrefix) any.push(sql`o.tracking_number like ${`${s.trackingPrefix}%`}`);
    // The names go through the trigram indexes of 0039 (ILIKE with a pattern of 3 characters at least).
    if (s.namePattern)
      any.push(sql`o.sender_name ilike ${s.namePattern}`, sql`r.name ilike ${s.namePattern}`);
    conds.push(sql`(${sql.join(any, sql` or `)})`);
  }
  if (f.service?.length) conds.push(sql`o.service in (${inList(f.service)})`);
  if (f.zone)
    conds.push(
      sql`(coalesce(o.departure_zone_id, pa.zone_id) = ${f.zone}::uuid or coalesce(o.arrival_zone_id, ra.zone_id) = ${f.zone}::uuid)`,
    );
  if (f.driverId)
    conds.push(
      sql`exists (select 1 from core.missions m where m.order_id = o.id and m.driver_id = ${f.driverId}::uuid and ${ACTIVE_MISSION})`,
    );
  if (f.customerRecordId)
    conds.push(
      sql`(o.owner_account_id = ${f.customerRecordId}::uuid or o.owner_company_id = ${f.customerRecordId}::uuid)`,
    );
  // "Sans livreur": a confirmed order with no active pickup mission. A mission still `proposed` is active.
  if (f.unassigned === true)
    conds.push(
      sql`o.status = 'confirmed' and not exists (select 1 from core.missions m where m.order_id = o.id and m.kind = 'pickup' and ${ACTIVE_MISSION})`,
    );
  if (f.late === true)
    conds.push(
      sql`(${STAFF_ETA_AT} < ${f.at.toISOString()}::timestamptz and o.status not in (${inList(FINAL_ORDER_STATES)}))`,
    );
  return conds;
}

/** BOR8: the one read of a suspension, for the early answer and for the insert. */
async function suspendedIn(tx: Tx, owner: CustomerOwner): Promise<boolean> {
  const r = await tx.execute(
    owner.company
      ? sql`select suspended_at from core.companies where id = ${owner.company}::uuid`
      : sql`select suspended_at from core.accounts where id = ${owner.account}::uuid`,
  );
  return (r.rows as Raw[])[0]?.suspended_at != null;
}

/** SEC3: `core.new_account_facts` (0215), inside a transaction that already acts (nobody, for a guest). */
async function newAccountFactsIn(tx: Tx, who: NewAccountWho, at: Date): Promise<NewAccountFacts> {
  const since = new Date(at.getTime() - PROVISIONAL.newAccounts.windowMs).toISOString();
  const r = await tx.execute(
    sql`select * from core.new_account_facts(${who.company}::uuid, ${who.guestPhone ? normalizePhone(who.guestPhone) : null},
          ${normalizePhone(who.recipientPhone)}, ${since}::timestamptz)`,
  );
  const f = r.rows[0] as Raw;
  return {
    approved: f.approved === true,
    delivered: f.delivered === true,
    recent: int(f.recent),
    waiting: int(f.waiting),
    toRecipient: int(f.to_recipient),
  };
}

/** `core.account_credit_check` (0074), inside a transaction that already acts: null when the payment on account is allowed. */
async function creditRefusal(tx: Tx, companyId: string | null, amountMillimes: number, at: Date) {
  const r = await tx.execute(
    sql`select core.account_credit_check(${companyId}::uuid, ${amountMillimes}::bigint, ${at.toISOString()}::timestamptz) as refusal`,
  );
  return (r.rows[0] as { refusal: CreditRefusal | null }).refusal;
}

/** The reads and writes of the order module. Every call runs under the actor, so the RLS decides who sees what. */
export class OrdersRepo implements OrdersPort {
  private readonly pricing: PricingRepo;
  /** `priceService` is only for `editOrder`: its price and zone rules, run on the transaction of the edit. */
  constructor(
    private readonly db: Db,
    private readonly priceService?: Pick<PricingService, "inTx">,
  ) {
    this.pricing = new PricingRepo(db);
  }

  private run<T>(actor: Actor | null, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return actor ? this.db.withActor(actor, fn) : this.db.withNoActor(fn);
  }

  /** #139: a write of `DEADLOCK_RETRY` (db/retry.ts): a deadlock re-runs `fn` once, on a fresh transaction. */
  private runRetry<T>(op: DeadlockRetryOp, actor: Actor, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.withActor(actor, fn, op);
  }

  async findByScope(
    actor: Actor,
    scope: string,
  ): Promise<{ order: OrderOut; bodyHash: string | null } | null> {
    return this.run(actor, async (tx) => {
      const order = (await this.read(tx, sql`o.idempotency_scope = ${scope}`))[0];
      if (!order) return null;
      const hash = (
        await tx.execute(
          sql`select idempotency_body_hash as h from core.orders where id = ${order.id}::uuid`,
        )
      ).rows[0] as Raw | undefined;
      return {
        order: stripCursor(order),
        bodyHash: (hash?.h as string | null | undefined) ?? null,
      };
    });
  }

  async readQuote(actor: Actor | null, id: string): Promise<ReadQuote | null> {
    return this.run(actor, (tx) => this.pricing.readQuote(tx, id));
  }

  async settings(actor: Actor | null): Promise<Settings> {
    return this.run(actor, (tx) => this.pricing.settingsRow(tx));
  }

  async phoneAccount(phone: string): Promise<{
    kind: "none" | "light" | "full";
    returnBalanceMillimes: number;
    suspended: boolean;
  }> {
    const r = await this.db.withNoActor((tx) =>
      tx.execute(
        sql`select state, return_balance, suspended from core.order_phone_account(${phone})`,
      ),
    );
    const row = r.rows[0] as {
      state: "none" | "light" | "full";
      return_balance: string | number;
      suspended: boolean;
    };
    return {
      kind: row.state,
      returnBalanceMillimes: Number(row.return_balance),
      suspended: row.suspended,
    };
  }

  newAccountFacts(actor: Actor | null, who: NewAccountWho, at: Date): Promise<NewAccountFacts> {
    return this.run(actor, (tx) => newAccountFactsIn(tx, who, at));
  }

  suspended(actor: Actor, owner: CustomerOwner): Promise<boolean> {
    return this.run(actor, (tx) => suspendedIn(tx, owner));
  }

  async guestOrderOwner(scope: string): Promise<string | null> {
    if (!scope.startsWith("guest:")) return null;
    const r = await this.db.withNoActor((tx) =>
      tx.execute(sql`select core.guest_order_owner(${scope}) as owner`),
    );
    return ((r.rows as Raw[])[0]?.owner as string | null | undefined) ?? null;
  }

  async insertGuest(plan: GuestPlan): Promise<{ order: OrderOut; accountId: string }> {
    const { guest, autoConfirmFor, ...base } = plan;
    return this.db.withNoActor(async (tx) => {
      let light: { id: string; created: boolean; verified_before: boolean };
      try {
        light = (
          await tx.execute(
            sql`select id, created, verified_before from core.light_account_for_order(${guest.phone}, ${guest.name}, ${guest.locale}, ${base.at.toISOString()}::timestamptz)`,
          )
        ).rows[0] as { id: string; created: boolean; verified_before: boolean };
      } catch (error) {
        // a full account appeared with this phone after the check (a race): the same answer as the check gives
        const cause = (error as { cause?: { code?: string; constraint?: string } }).cause;
        if (cause?.code === "23505" && cause.constraint === "accounts_phone_full")
          throw new ApiError("RULE_REFUSED", [{ name: "sender.phone", reason: "accountExists" }]);
        throw error;
      }
      // B2: from here the transaction acts as the light account (transaction-local, as Db.withActor sets it).
      await tx.execute(
        sql`select set_config('app.user_id', ${light.id}, true), set_config('app.company_id', '', true), set_config('app.role', 'individual', true)`,
      );
      const actor: Actor = { userId: light.id, accountId: light.id, role: "individual" };
      // S1 (review of #181): an account that holds personal data leaves a trace the day it is made: no phone, no name (R105), the
      // light account as the actor (the audit policy of the app wants the actor to be the identity set above), in the same transaction.
      if (light.created)
        await tx.execute(
          sql`insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
              values (${light.id}::uuid, 'individual', 'account.createLight', 'account', ${light.id}, '{}'::jsonb)`,
        );
      const order = await this.insertIn(tx, {
        ...base,
        actor,
        markPhoneVerified: false,
        autoConfirm: autoConfirmFor(light.verified_before),
        verifiedBefore: light.verified_before,
      });
      return { order, accountId: light.id };
    }, "createOrder");
  }

  promoStillOpen(
    actor: Actor | null,
    promoCodeId: string,
    owner: CustomerOwner,
    phone?: string,
  ): Promise<boolean> {
    return this.run(actor, async (tx) => {
      const r = await tx.execute(
        sql`select core.promo_code_still_open(${promoCodeId}::uuid, ${owner.account}::uuid, ${owner.company}::uuid, ${phone ?? null}) as open`,
      );
      return Boolean((r.rows[0] as Raw).open);
    });
  }

  accountCreditRefusal(actor: Actor, companyId: string, amountMillimes: number, at: Date) {
    return this.run(actor, (tx) => creditRefusal(tx, companyId, amountMillimes, at));
  }

  async returnBalance(actor: Actor): Promise<number> {
    return this.run(actor, async (tx) => {
      const r = await tx.execute(sql`select core.return_balance(${actor.userId}::uuid) as b`);
      return Number((r.rows[0] as Raw).b);
    });
  }

  async readAccount(actor: Actor): Promise<AccountRow | null> {
    return this.run(actor, async (tx) => {
      const r = await tx.execute(
        sql`select status, role, phone_e164, phone_verified_at from core.accounts where id = ${actor.userId}::uuid`,
      );
      const a = (r.rows as Raw[])[0];
      return a
        ? {
            status: a.status as string,
            role: a.role as string,
            phone: (a.phone_e164 as string | null) ?? null,
            phoneVerified: a.phone_verified_at != null,
          }
        : null;
    });
  }

  /**
   * BO-04 (GH-221, P2c): the customer a staff member orders for, through `core.phone_order_customer` (0041): the definer reads the STORED role of
   * the caller (42501 for anyone but Agent, Operations, Admin) and answers null for every account that is not a customer to order for.
   */
  async phoneCustomer(actor: Actor, customerId: string): Promise<PhoneCustomer | null> {
    return this.definer(() => this.run(actor, (tx) => this.readPhoneCustomer(tx, customerId)));
  }

  private async readPhoneCustomer(tx: Tx, customerId: string): Promise<PhoneCustomer | null> {
    const r = await tx.execute(sql`select core.phone_order_customer(${customerId}::uuid) as c`);
    const c = (r.rows as Raw[])[0]?.c as Raw | null | undefined;
    if (!c) return null;
    return {
      id: c.id as string,
      role: c.role as PhoneCustomer["role"],
      phone: (c.phone as string | null) ?? null,
      phoneVerified: c.phone_verified === true,
      companyId: (c.company_id as string | null) ?? null,
      returnBalanceMillimes: int(c.return_balance_millimes),
    };
  }

  // ---- create -----------------------------------------------------------------------------------------------

  async insert(plan: OrderPlan): Promise<OrderOut> {
    // A customer's own order and a phone order differ in who owns the rows and whose account is guarded; the rest is one path.
    const run = () => this.runRetry("createOrder", plan.actor, (tx) => this.insertIn(tx, plan));
    return plan.customer ? this.definer(run) : run();
  }

  /** APP-01: an account made by the Android app has no name; its first order gives it the sender's, if the phone is its own (0158). */
  private async nameCustomer(
    tx: Tx,
    account: string,
    sender: OrderPlan["body"]["sender"],
    at: Date,
  ): Promise<void> {
    await tx.execute(
      sql`select core.name_customer_from_order(${account}::uuid, ${normalizePhone(sender.phone)}, ${sender.name}, ${at.toISOString()}::timestamptz)`,
    );
  }

  /** The insert of `insert`, inside a transaction that already acts as `plan.actor`. */
  private async insertIn(tx: Tx, plan: OrderPlan): Promise<OrderOut> {
    const { actor, body, quote, at } = plan;
    // CMD-11: first of all, so a stop or a skip that committed before this insert wins.
    const recurring = plan.recurring ? await claimRecurringDay(tx, plan) : null;
    let owner: CustomerOwner;
    if (plan.customer) {
      // BO-04: the customer is read again under its row lock (FOR SHARE, in the definer), before anything is written: a close (R105) that
      // committed since the service's read is seen here. Order of locks: the customer's account when it has no name yet (#566), the staff
      // account, the customer's. The name comes before the FOR SHARE: several agents at once must not all hold the share lock and then ask
      // for this one. It writes nothing for a company or over a name, and a refusal below rolls it back.
      await this.nameCustomer(tx, plan.customer.id, body.sender, at);
      const c = await this.readPhoneCustomer(tx, plan.customer.id);
      if (!c) throw new ApiError("NOT_FOUND");
      if (!c.phoneVerified)
        throw new ApiError("RULE_REFUSED", [{ name: "customer_id", reason: "phoneNotVerified" }]);
      if (plan.returnFeeApplies && cashOrderBlocked(body.payment_mode, c.returnBalanceMillimes))
        throw new ApiError("RULE_REFUSED", [{ name: "payment_mode", reason: "returnFeeDue" }]);
      owner =
        c.role === "merchant"
          ? { account: null, company: c.companyId }
          : { account: c.id, company: null };
    } else {
      owner =
        actor.role === "merchant"
          ? { account: null, company: actor.accountId }
          : { account: actor.userId, company: null };
      // SEC3: two orders at once of a company without an approved contract queue here, so both cannot pass a cap. Before any row lock.
      if (owner.company)
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended('new-orders:' || ${owner.company}::text, 0))
               where not core.company_has_approved_contract(${owner.company}::uuid)`,
        );
      // Before the FOR SHARE below: two first orders at once must not both hold the share lock and then ask for this one.
      if (owner.account) await this.nameCustomer(tx, owner.account, body.sender, at);
      // B1 (GH-23, RV-20): the status of the account is read again FOR SHARE inside the write transaction, before anything is written. The
      // read of the service is the early answer; this one is the guard: a close that committed in between is seen here, and one that comes
      // later waits for this transaction (the account row is always locked first).
      // SEC3: a private customer's row is locked against its own other orders (`for no key update`), for the caps below.
      const open = (
        await tx.execute(
          sql`select status from core.accounts where id = ${actor.userId}::uuid ${owner.company ? sql`for share` : sql`for no key update`}`,
        )
      ).rows[0] as Raw | undefined;
      if (!open || open.status !== "active") throw new ApiError("ACCESS_DENIED");
      // R605 (GH-182, B1): the return balance read again under the account lock, before anything is written. The service refused it
      // before the proof was spent; a refusal here costs the proof only when a charge was written in between (a race).
      if (plan.returnFeeApplies) {
        const r = await tx.execute(sql`select core.return_balance(${actor.userId}::uuid) as b`);
        if (cashOrderBlocked(body.payment_mode, Number((r.rows[0] as Raw).b)))
          throw new ApiError("RULE_REFUSED", [{ name: "payment_mode", reason: "returnFeeDue" }]);
      }
    }
    // BOR8: asked again inside the write transaction. No row lock: an order that commits at the same instant as the suspension counts as
    // placed before it.
    if (await suspendedIn(tx, owner))
      throw new ApiError("RULE_REFUSED", [
        { name: plan.customer ? "customer_id" : "account", reason: "accountSuspended" },
      ]);
    // SEC3 (R104): asked again under the lock taken above. Every channel that places an order ends here.
    if (!plan.customer) {
      const { company } = owner;
      const refusal = newAccountRefusal(
        body,
        company,
        await newAccountFactsIn(tx, { company, recipientPhone: body.recipient.phone }, at),
      );
      if (refusal) throw refusal;
    }
    // R104, R211: asked again inside the write transaction, before anything is written. The service's answer came before the proof was
    // spent; this one sees a company closed or a contract ended since then, and takes the company's credit lock until the commit, so two
    // orders at once cannot both pass the limit.
    if (body.payment_mode === "account") {
      const refusal = await creditRefusal(tx, owner.company, quote.totalMillimes, at);
      if (refusal) throw new ApiError("RULE_REFUSED", [{ name: "payment_mode", reason: refusal }]);
    }
    // R209: the code a caller read to the agent is the proof of the order of that call, and an order never confirms itself with its own proof.
    // The first order of a customer whose phone was proved that way waits for an agent, as a guest's first order does.
    // Only their own orders made since that proof count, never a colleague's: the ones they placed, or the ones staff took for them by phone,
    // which always carry their phone as the sender's (R102, checked by the service).
    const ownProof =
      plan.customer !== null &&
      (
        await tx.execute(
          sql`select a.phone_proved_to_staff and not exists (select 1 from core.orders o
                where (o.owner_account_id = ${owner.account}::uuid or o.owner_company_id = ${owner.company}::uuid)
                  and o.created_at >= a.phone_verified_at
                  and (o.created_by = a.id
                    or (o.sender_phone = a.phone_e164
                      and exists (select 1 from core.accounts s where s.id = o.created_by and s.kind = 'staff')))) as own_proof
                from core.accounts a where a.id = ${plan.customer.id}::uuid`,
        )
      ).rows[0]?.own_proof === true;
    const address = async (
      a: { text: string; landmark?: string; pin?: { x: number; y: number } | null },
      zoneId: string,
    ) => {
      const r = await tx.execute(
        sql`insert into core.addresses (owner_account_id, owner_company_id, line, landmark, location, zone_id, archived_at)
              values (${owner.account}::uuid, ${owner.company}::uuid, ${a.text}, ${a.landmark ?? ""}, ${pointOf(a.pin)}, ${zoneId}::uuid,
                      ${at.toISOString()}::timestamptz)
              returning id`,
      );
      return (r.rows as Raw[])[0]!.id as string;
    };
    // GH-122 Q2 Q7: every row an order inserts is the ORDER's: archived at once, the pickup address too, so `archived_at is null`
    // means "saved" in the address book and an edit there never changes an order. A recipient the customer asked to save
    // (`save`) is a SEPARATE copy: its own address row and its own recipient row, not archived. The erasure of R105 covers both.
    const keep = body.recipient.save === true;
    const pickupId = await address(body.sender.address, quote.departureZoneId);
    const deliveryId = await address(body.recipient.address, quote.arrivalZoneId);
    const recipient = await tx.execute(
      sql`insert into core.recipients (owner_account_id, owner_company_id, name, phone_e164, address_id, locale, archived_at)
            values (${owner.account}::uuid, ${owner.company}::uuid, ${body.recipient.name}, ${body.recipient.phone}, ${deliveryId}::uuid,
                    ${body.recipient.sms_locale ?? "fr"}, ${at.toISOString()}::timestamptz)
            returning id`,
    );
    const recipientId = (recipient.rows as Raw[])[0]!.id as string;
    if (keep) {
      // Text, landmark, pin and délégation, like POST /v1/me/recipients (CMD-02; R201 checks them again when used).
      const copy = await tx.execute(
        sql`insert into core.addresses (owner_account_id, owner_company_id, line, landmark, location, zone_id)
              values (${owner.account}::uuid, ${owner.company}::uuid, ${body.recipient.address.text}, ${body.recipient.address.landmark ?? ""},
                      ${pointOf(body.recipient.save_pin === false ? null : body.recipient.address.pin)}, ${quote.arrivalZoneId}::uuid)
              returning id`,
      );
      await tx.execute(
        sql`insert into core.recipients (owner_account_id, owner_company_id, name, phone_e164, address_id, locale)
              values (${owner.account}::uuid, ${owner.company}::uuid, ${body.recipient.name}, ${body.recipient.phone},
                      ${(copy.rows as Raw[])[0]!.id as string}::uuid, ${body.recipient.sms_locale ?? "fr"})`,
      );
    }

    const delivery = body.service.slot ?? null;
    const { id: orderId, tracking } = await this.insertOrder(
      tx,
      plan,
      owner,
      pickupId,
      recipientId,
      delivery,
    );
    const values = body.parcel.parcels.map(
      (p, i) =>
        sql`(${orderId}::uuid, ${i + 1}, ${`${tracking}-${i + 1}`}, ${body.parcel.type}, ${p.weight_g}, ${plan.proofLevels[i]!}, ${plan.codMillimes[i]!})`,
    );
    await tx.execute(
      sql`insert into core.parcels (order_id, position, barcode, size, weight_declared_g, proof_level, cod_millimes) values ${sql.join(values, sql`, `)}`,
    );
    await tx.execute(sql`select core.record_order_created(${orderId}::uuid)`);
    if (recurring) await settleRecurringDay(tx, plan, recurring, orderId);
    if (plan.customer)
      await tx.execute(
        sql`select core.journal_phone_order(${orderId}::uuid, ${plan.customer.id}::uuid)`,
      );
    if (plan.markPhoneVerified) {
      await tx.execute(
        sql`select core.mark_phone_verified(${actor.userId}::uuid, ${at.toISOString()}::timestamptz)`,
      );
    }
    // The SMS is written as a template key, the order and the language: no phone, no number, no text (R105, R903).
    const payload = {
      template: "tracking",
      order_id: orderId,
      locale: body.recipient.sms_locale ?? "fr",
    };
    await tx.execute(
      sql`insert into core.outbox (topic, payload) values ('sms.tracking', ${JSON.stringify(payload)}::jsonb)`,
    );
    // CLX1 (CMD-06): the confirmation e-mail, ids only (no address, name or text). PROVISIONAL: at creation, and none for the file
    // import (a 500-line file would send 500 e-mails). The worker drops it when the account has no e-mail or refused them.
    if (plan.confirmationEmail) {
      const email = {
        template: "orderConfirmation",
        order_id: orderId,
        account_id: plan.customer?.id ?? actor.userId,
      };
      await tx.execute(
        sql`insert into core.outbox (topic, payload) values (${ORDER_EMAIL_TOPIC}, ${JSON.stringify(email)}::jsonb)`,
      );
      // CMD-06: "confirmation par SMS et e-mail": the same orders get the sender's SMS, ids only.
      const sms = { ...email, template: "orderCreated" };
      await tx.execute(
        sql`insert into core.outbox (topic, payload) values (${ORDER_SMS_TOPIC}, ${JSON.stringify(sms)}::jsonb)`,
      );
    }
    // R209: the API decides under the lock (the domain rule), the definer only compares and sets (the system, no actor).
    const locked = await this.lock(tx, orderId, "creator");
    // R209, BO-05: every cause that keeps the order waiting is written on it.
    const risk = await this.riskReasons(tx, orderId, at);
    const waiting = autoConfirmBlocks({
      phoneVerified: plan.verifiedBefore && !ownProof,
      addressesPinned: !locked.addressUnconfirmed,
      totalMillimes: locked.totalMillimes,
      capMillimes: locked.settings.autoConfirmMaxMillimes,
      lines: locked.lines,
      holdReasons: risk,
    });
    if (waiting.length > 0) {
      // The names are the domain's own list, never an input: safe in an array literal.
      await tx.execute(
        sql`select core.hold_order(${orderId}::uuid, ${`{${waiting.join(",")}}`}::text[])`,
      );
    }
    if (!ownProof && plan.autoConfirm(locked, risk)) {
      await tx.execute(
        sql`select core.auto_confirm_order(${orderId}::uuid, ${at.toISOString()}::timestamptz)`,
      );
    }
    return (await this.read(tx, sql`o.id = ${orderId}::uuid`))[0]!;
  }

  /** R209, BO-05: the facts of the customer from the database, the rule of the domain. */
  private async riskReasons(tx: Tx, orderId: string, at: Date): Promise<HoldReason[]> {
    const risk = (
      (
        await tx.execute(
          sql`select r.late_payment, r.refusals, s.auto_confirm_refusals_count as refusals_limit
                from core.order_risk(${orderId}::uuid, ${at.toISOString()}::timestamptz) r, core.pricing_settings s`,
        )
      ).rows as Raw[]
    )[0]!;
    return holdReasonsOf({
      latePayment: Boolean(risk.late_payment),
      refusals: int(risk.refusals),
      refusalsLimit: risk.refusals_limit === null ? null : int(risk.refusals_limit),
    });
  }

  /** The order row. A collision on the tracking number rolls back to the savepoint and draws another (R203). */
  private async insertOrder(
    tx: Tx,
    plan: OrderPlan,
    owner: { account: string | null; company: string | null },
    pickupId: string,
    recipientId: string,
    delivery: { start_at: string; end_at: string } | null,
  ): Promise<{ id: string; tracking: string }> {
    const { actor, body, quote, at } = plan;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        // An explicit SAVEPOINT: `tx.transaction()` of this `Tx` would be a second BEGIN and COMMIT, and the identity
        // of the actor (transaction-local settings) would be lost.
        await tx.execute(sql`savepoint order_row`);
        try {
          const r = await tx.execute(
            sql`insert into core.orders (tracking_number, owner_account_id, owner_company_id, created_by, idempotency_scope,
                  service, payment_mode, freight_payer, recipient_locale, total_millimes, pickup_address_id, recipient_id,
                  quote_id, lines, null_lines, price_list_valid_from, price_list_id, departure_zone_id, arrival_zone_id, address_unconfirmed,
                  sender_name, sender_phone, pickup_slot_start, pickup_slot_end, delivery_slot_start, delivery_slot_end,
                  delivery_instructions, content, fragile, packaging, declared_value_millimes, freight_payer_accepted,
                  terms_accepted_at, idempotency_body_hash, surcharges, promo_code_id, shop_reference)
                values (${plan.newTrackingNumber()}, ${owner.account}::uuid, ${owner.company}::uuid, ${actor.userId}::uuid, ${plan.scope},
                  ${quote.service}, ${body.payment_mode}, ${plan.freightPayer}, ${body.recipient.sms_locale ?? "fr"},
                  ${quote.totalMillimes}, ${pickupId}::uuid, ${recipientId}::uuid,
                  ${quote.id}::uuid, ${JSON.stringify(quote.lines)}::jsonb, ${sql.raw("array[")}${sql.join(
                    plan.nullLines.map((k) => sql`${k}`),
                    sql`, `,
                  )}${sql.raw("]::text[]")},
                  ${quote.priceListValidFrom.toISOString()}::timestamptz, ${quote.priceListId}::uuid, ${quote.departureZoneId}::uuid, ${quote.arrivalZoneId}::uuid,
                  ${plan.addressUnconfirmed}, ${body.sender.name}, ${body.sender.phone},
                  ${body.sender.slot.start_at}::timestamptz, ${body.sender.slot.end_at}::timestamptz,
                  ${delivery ? sql`${delivery.start_at}::timestamptz` : sql`null`}, ${delivery ? sql`${delivery.end_at}::timestamptz` : sql`null`},
                  ${body.recipient.instructions ?? ""}, ${body.parcel.content}, ${quote.fragile}, ${quote.packaging},
                  ${quote.declaredValueMillimes}, ${body.freight_payer_accepted ?? false}, ${at.toISOString()}::timestamptz,
                  ${plan.scope ? plan.bodyHash : null}, ${JSON.stringify(quote.surcharges)}::jsonb, ${quote.promo?.id ?? null}::uuid,
                  ${plan.shopReference})
                returning id, tracking_number`,
          );
          const row = (r.rows as Raw[])[0]!;
          await tx.execute(sql`release savepoint order_row`);
          return { id: row.id as string, tracking: row.tracking_number as string };
        } catch (error) {
          await tx.execute(sql`rollback to savepoint order_row`);
          throw error;
        }
      } catch (error) {
        // CMD-10: the trigger of 0131 found the code stopped or used up since the early check (a race).
        if (pgCode(error) === "PM001")
          throw new ApiError("RULE_REFUSED", [{ name: "promo_code", reason: "promoInvalid" }]);
        const check = checkViolationOf(error);
        if (check !== undefined) {
          new Logger("orders").error(
            `CHECK ${check || "(unnamed)"} refused an order row that the service let through: a rule is missing before the insert`,
          );
          throw new ApiError("INTERNAL_ERROR");
        }
        const constraint = constraintOf(error);
        if (constraint === undefined) throw error;
        if (/idempotency_scope/.test(constraint)) throw new ScopeTaken();
        if (!/tracking_number/.test(constraint)) throw error;
        // a tracking number already used: the savepoint is rolled back, draw another
      }
    }
    throw new Error("no free tracking number after 5 draws");
  }

  // ---- read -------------------------------------------------------------------------------------------------

  /** Orders and their parcels, the parcels of the whole page in one query (no N+1). */
  private async read(
    tx: Tx,
    where: SQL,
    tail: SQL = sql`order by o.created_at desc, o.id desc`,
  ): Promise<(OrderOut & { cursor: string })[]> {
    return (await this.readPage(tx, where, tail)).items;
  }

  /**
   * One page of orders, each with what the screen needs besides the row, read ONCE for the whole page (GH-120a):
   * - the arrival of the driver, from `core.pickup_arrivals`, one call for the page, only for the orders that are `assigned` (the only
   *   state in which the option depends on it) and only for the orders that are shown (`keep`): the definer caps its array at the list maximum;
   * - the amount of the cancel fee before a cancel, from `pricing_settings`, read once and only when some order is `withFee`;
   * - the time of the latest proof of each parcel, named columns only (the app can read the whole `proofs` row: never `file_id`, `location`,
   *   `validated_by`).
   * The option itself comes from `cancelOption` and `cancelFeeOf` of packages/domain: the one rule (supervisor S2).
   * `keep` is the page size: the list reads one row more to know whether a next page exists, and that row gets none of the above.
   */
  private async readPage(
    tx: Tx,
    where: SQL,
    tail: SQL = sql`order by o.created_at desc, o.id desc`,
    keep?: number,
  ): Promise<{ items: (OrderOut & { cursor: string })[]; more: boolean }> {
    const fetched = (
      await tx.execute(sql`select ${ORDER_COLUMNS} ${ORDER_JOINS} where ${where} ${tail}`)
    ).rows as Raw[];
    const rows = keep === undefined ? fetched : fetched.slice(0, keep);
    const more = fetched.length > rows.length;
    if (rows.length === 0) return { items: [], more };
    const ids = sql.join(
      rows.map((r) => sql`${r.id as string}::uuid`),
      sql`, `,
    );
    const parcels = (
      await tx.execute(
        sql`select id, order_id, position, barcode, size, weight_declared_g, weight_measured_g, proof_level, status, attempts, cod_millimes from core.parcels
             where order_id in (${ids}) order by order_id, position nulls last, created_at, id`,
      )
    ).rows as Raw[];
    const by = new Map<string, Raw[]>();
    for (const p of parcels)
      by.set(p.order_id as string, [...(by.get(p.order_id as string) ?? []), p]);

    const proofAt = new Map<string, string>();
    if (parcels.length > 0) {
      const parcelIds = sql.join(
        parcels.map((p) => sql`${p.id as string}::uuid`),
        sql`, `,
      );
      const proofs = (
        await tx.execute(
          sql`select parcel_id, max(captured_at) as captured_at from core.proofs where parcel_id in (${parcelIds}) group by parcel_id`,
        )
      ).rows as Raw[];
      for (const p of proofs) proofAt.set(p.parcel_id as string, iso(p.captured_at));
    }

    const assigned = rows.filter((r) => r.status === "assigned").map((r) => r.id as string);
    const arrivals = new Map<string, unknown>();
    if (assigned.length > 0) {
      const list = sql`array[${sql.join(
        assigned.map((id) => sql`${id}::uuid`),
        sql`, `,
      )}]::uuid[]`;
      for (const a of (
        await tx.execute(sql`select order_id, arrived_at from core.pickup_arrivals(${list})`)
      ).rows as Raw[])
        arrivals.set(a.order_id as string, a.arrived_at);
    }
    // R505 (BOR5): charged and pending travel fees, one call for the page. An order the definer does not answer for has no value (the field is
    // optional: unknown).
    const travel = new Map<string, { charged: number; pending: number }>();
    for (const t of (
      await tx.execute(
        sql`select order_id, charged_millimes, pending_millimes from core.order_travel_fees(array[${ids}]::uuid[])`,
      )
    ).rows as Raw[])
      travel.set(t.order_id as string, {
        charged: int(t.charged_millimes),
        pending: int(t.pending_millimes),
      });
    let fee: number | undefined;
    const feeSetting = async (): Promise<number> => {
      fee ??= int(
        (
          (await tx.execute(sql`select cancel_fee_millimes from core.pricing_settings`))
            .rows as Raw[]
        )[0]!.cancel_fee_millimes,
      );
      return fee;
    };

    const items: (OrderOut & { cursor: string })[] = [];
    for (const r of rows) {
      // RV-28: the definer answers one row for every order it may read, with a null arrival when the driver is not there yet. An
      // `assigned` order that RLS showed and the definer did not answer for is a disagreement of the two (the claim of the session and the
      // stored role): `free` would be a fact nobody checked, so the read fails and says which order.
      if (r.status === "assigned" && !arrivals.has(r.id as string)) {
        new Logger("orders").error(
          `pickup_arrivals gave no row for the assigned order ${r.id as string} that the read returned: the cancel option is unknown`,
        );
        throw new ApiError("INTERNAL_ERROR");
      }
      const option = cancelOption(
        { status: r.status as OrderOut["status"] },
        arrivals.get(r.id as string) ? { arrivedAt: arrivals.get(r.id as string) } : null,
      );
      const travelFees = travel.get(r.id as string);
      const cancel_option = {
        option,
        fee_millimes: cancelFeeOf(option) === "applies" ? await feeSetting() : null,
        // A cancel with the cancellation fee ends the pending travel fees: only the charged ones stay to pay.
        ...(travelFees
          ? {
              travel_fees_millimes:
                travelFees.charged + (option === "withFee" ? 0 : travelFees.pending),
            }
          : {}),
      };
      items.push({
        ...toOrder(r, by.get(r.id as string) ?? [], proofAt, cancel_option),
        cursor: `${r.created_cursor as string}|${r.id as string}`,
      });
    }
    return { items, more };
  }

  async get(actor: Actor, id: string): Promise<OrderDetailOut | null> {
    return this.run(actor, async (tx) => {
      const order = (await this.read(tx, sql`o.id = ${id}::uuid`))[0];
      if (!order) return null;
      // BO-03: who made a change, the channel and the driver are for staff. A customer's read joins nothing of `accounts` (the RLS would
      // refuse it anyway) and gets null for both.
      const staff = isStaffRole(actor.role);
      // 120b: the order's own events (not those of its parcels or missions), oldest first. Only the status and the time are read here:
      // the app login cannot read `actor_id` or `location` (0007, RV-18).
      const events = (
        await tx.execute(
          sql`select e.seq, e.to_status, e.occurred_at from core.status_events e
               where e.order_id = ${id}::uuid and e.subject_type = 'order'
               order by e.occurred_at, e.seq`,
        )
      ).rows as Raw[];
      const actors = staff ? await this.eventActors(tx, id, events) : null;
      return {
        ...stripCursor(order),
        staff: staff ? await this.staffBlock(tx, id, actor.role) : null,
        events: events.map((e) => ({
          status: e.to_status as OrderDetailOut["events"][number]["status"],
          at: iso(e.occurred_at),
          actor: actors ? eventActorOf(actors.get(String(e.seq))!) : null,
        })),
      };
    });
  }

  /**
   * BO-03: who made each event, through `core.order_event_actors` (the app cannot read `actor_id`). The definer reads the STORED role: if
   * it gives no row for an event that RLS showed, the session's claim and the stored account disagree and the read fails (RV-28), as
   * `pickup_arrivals` does, instead of showing every change as a system one.
   */
  private async eventActors(
    tx: Tx,
    id: string,
    events: Raw[],
  ): Promise<Map<string, Parameters<typeof eventActorOf>[0]>> {
    const rows = (await tx.execute(sql`select * from core.order_event_actors(${id}::uuid)`))
      .rows as Raw[];
    const by = new Map(
      rows.map((r) => [
        String(r.seq),
        {
          hasActor: r.has_actor === true,
          role: (r.actor_role as string | null) ?? null,
          name: (r.actor_name as string | null) ?? null,
          status: (r.actor_status as string | null) ?? null,
        },
      ]),
    );
    if (events.some((e) => !by.has(String(e.seq)))) {
      new Logger("orders").error(
        `order_event_actors gave no row for an event of the order ${id} that the read returned: the actors are unknown`,
      );
      throw new ApiError("INTERNAL_ERROR");
    }
    return by;
  }

  /**
   * BO-03 (GH-221): what only staff see on an order. The channel: an order created by a staff account (on behalf of the customer, BO-04) is
   * `phone`, any other is `web`; `api` waits for API clients. The active mission is the latest of `MISSION_ACTIVE` and its driver.
   * Runs under the staff login: the policies of `accounts` and `missions` are the ones that let staff read them (staff_reads_customers).
   */
  private async staffBlock(
    tx: Tx,
    id: string,
    role: string,
  ): Promise<NonNullable<OrderDetailOut["staff"]>> {
    const creator = (
      await tx.execute(
        sql`select c.kind as creator_kind, o.hold_reasons from core.orders o left join core.accounts c on c.id = o.created_by where o.id = ${id}::uuid`,
      )
    ).rows as Raw[];
    const mission = (
      await tx.execute(
        sql`select m.id, m.kind, m.status, d.id as driver_id, d.full_name as driver_name, d.phone_e164 as driver_phone
              from core.missions m left join core.accounts d on d.id = m.driver_id
             where m.order_id = ${id}::uuid and ${ACTIVE_MISSION}
             order by m.offered_at desc, m.created_at desc, m.id desc limit 1`,
      )
    ).rows as Raw[];
    const m = mission[0];
    // BO-10: the recurrence that placed this order (the partial index of 0193). Its record is the company, else the private account.
    const recurring = (
      await tx.execute(
        sql`select r.id, coalesce(r.owner_company_id, r.owner_account_id) as customer_record_id
              from core.recurring_order_days d join core.recurring_orders r on r.id = d.recurring_order_id
             where d.order_id = ${id}::uuid`,
      )
    ).rows as Raw[];
    const made = recurring[0];
    return {
      channel: creator[0]?.creator_kind === "staff" ? "phone" : "web",
      recurring_order: made
        ? { id: made.id as string, customer_record_id: made.customer_record_id as string }
        : null,
      // DR05: the reasons are for who confirms the order. The credit of a customer is not shown to the other roles (DR02, DR14).
      hold_reasons: CONFIRM_ROLES.has(role)
        ? ((creator[0]?.hold_reasons ?? []) as HoldReason[])
        : [],
      driver:
        m && m.driver_id && m.driver_phone
          ? {
              id: m.driver_id as string,
              name: (m.driver_name as string | null) ?? "",
              phone: m.driver_phone as string,
            }
          : null,
      active_mission: m
        ? {
            id: m.id as string,
            kind: m.kind as "pickup" | "delivery",
            status: m.status as "proposed" | "accepted" | "arrived",
          }
        : null,
    };
  }

  async list(actor: Actor, q: ListQuery): Promise<OrderListOut | "badCursor"> {
    const conds: SQL[] = [sql`true`];
    if (q.status?.length) {
      const inStatus = sql`o.status in (${sql.join(
        q.status.map((s) => sql`${s}`),
        sql`, `,
      )})`;
      // SUI-02: a failed parcel counts whatever the order's status says
      conds.push(
        q.includeDeliveryFailed
          ? sql`(${inStatus} or exists (select 1 from core.parcels p where p.order_id = o.id and p.status = 'delivery_failed'))`
          : inStatus,
      );
    }
    if (q.from)
      conds.push(sql`o.created_at >= (${q.from}::date)::timestamp at time zone 'Africa/Tunis'`);
    if (q.to)
      conds.push(sql`o.created_at < ((${q.to}::date + 1)::timestamp at time zone 'Africa/Tunis')`);
    if (q.tracking) conds.push(sql`o.tracking_number = ${q.tracking}`);
    if (q.reference !== undefined) conds.push(sql`o.shop_reference = ${q.reference}`);
    // R208 (RA9): the row that is pending AND still open (`core.weight_price_open`)
    if (q.weight_price === "pending")
      conds.push(
        sql`exists (select 1 from core.order_weight_prices w where w.order_id = o.id and w.status = 'pending'
                     and w.id = core.weight_price_open(o.id))`,
      );
    // R503 (P01): the parcels `gestion.merchant_dashboard` counts, whatever the order's state.
    if (q.parcel_status)
      conds.push(
        sql`exists (select 1 from core.parcels p where p.order_id = o.id and p.status = ${q.parcel_status})`,
      );
    if (q.staff) conds.push(...staffConditions(q.staff));
    if (q.cursor) {
      const m = TIMED_CURSOR.exec(Buffer.from(q.cursor, "base64url").toString("utf8"));
      if (!m || !isStorableTimestamp(m[1]!)) return "badCursor"; // a pattern is not a date: 2026-13-45 or year 0000 would be a 500 from the cast
      conds.push(sql`(o.created_at, o.id) < (${m[1]}::timestamptz, ${m[2]}::uuid)`);
    }
    return this.run(actor, async (tx) => {
      const { items, more } = await this.readPage(
        tx,
        sql.join(conds, sql` and `),
        sql`order by o.created_at desc, o.id desc limit ${q.limit + 1}`,
        q.limit,
      );
      const last = items[items.length - 1];
      const summaries = isStaffRole(actor.role)
        ? await this.staffSummaries(tx, items, actor.role)
        : null;
      return {
        items: items.map((o) =>
          summaries ? { ...stripCursor(o), staff_summary: summaries.get(o.id)! } : stripCursor(o),
        ),
        next_cursor: more && last ? Buffer.from(last.cursor, "utf8").toString("base64url") : null,
      };
    });
  }

  /** BO-03, BO-05: the driver of the active mission and why the order waits, one query for the page. */
  private async staffSummaries(
    tx: Tx,
    orders: readonly OrderOut[],
    role: string,
  ): Promise<Map<string, NonNullable<OrderOut["staff_summary"]>>> {
    if (orders.length === 0) return new Map();
    const ids = sql.join(
      orders.map((o) => sql`${o.id}::uuid`),
      sql`, `,
    );
    const rows = (
      await tx.execute(sql`
        select o.id, o.hold_reasons,
               (select d.full_name from core.missions m join core.accounts d on d.id = m.driver_id
                 where m.order_id = o.id and ${ACTIVE_MISSION}
                 order by m.offered_at desc, m.created_at desc, m.id desc limit 1) as driver_name
          from core.orders o where o.id in (${ids})`)
    ).rows as Raw[];
    const by = new Map(rows.map((r) => [r.id as string, r]));
    return new Map(
      orders.map((o) => [
        o.id,
        {
          driver_name: (by.get(o.id)?.driver_name as string | null) ?? null,
          // DR05: for who confirms the order, and only while it waits
          hold_reasons:
            CONFIRM_ROLES.has(role) && o.status === "received"
              ? ((by.get(o.id)?.hold_reasons ?? []) as HoldReason[])
              : [],
        },
      ]),
    );
  }

  // ---- cancel and confirm (4b-2b) ---------------------------------------------------------------------------------------

  /** `core.lock_order`: the checks of who asks, the lock (order, then missions), and the facts. Plus the two settings. */
  private async lock(
    tx: Tx,
    id: string,
    mode: "cancel" | "confirm" | "creator",
  ): Promise<LockedOrder> {
    const r = await tx.execute(sql`select core.lock_order(${id}::uuid, ${mode}) as f`);
    const f = (r.rows as Raw[])[0]!.f as Raw;
    const s = (
      (
        await tx.execute(
          sql`select cancel_fee_millimes, auto_confirm_max_millimes from core.pricing_settings`,
        )
      ).rows as Raw[]
    )[0]!;
    return {
      status: f.status as LockedOrder["status"],
      totalMillimes: int(f.total_millimes),
      addressUnconfirmed: Boolean(f.address_unconfirmed),
      lines: f.lines as LockedOrder["lines"],
      pickupArrivedAt: (f.pickup_arrived_at as string | null) ?? null,
      cancelFee: (f.cancel_fee as LockedOrder["cancelFee"]) ?? null,
      cancelFeeMillimes: f.cancel_fee_millimes == null ? null : int(f.cancel_fee_millimes),
      canceledAt: (f.canceled_at as string | null) ?? null,
      settings: {
        cancelFeeMillimes: int(s.cancel_fee_millimes),
        autoConfirmMaxMillimes: int(s.auto_confirm_max_millimes),
      },
    };
  }

  async cancel(
    actor: Actor,
    id: string,
    decide: (f: LockedOrder) => CancelDecision,
    now: () => Date,
  ): Promise<CancelResultOut> {
    return this.definer(() =>
      this.runRetry("cancelOrder", actor, async (tx) => {
        const decision = decide(await this.lock(tx, id, "cancel"));
        if (decision.kind === "replay") return { status: "canceled" as const, fee: decision.fee };
        await tx.execute(
          sql`select core.cancel_order(${id}::uuid, ${decision.expectedStatus}, ${decision.fee}, ${decision.feeMillimes}::bigint, ${now().toISOString()}::timestamptz)`, // the clock is read after the lock (R406)
        );
        return { status: "canceled" as const, fee: decision.fee };
      }),
    );
  }

  answerWeightPrice(
    actor: Actor,
    id: string,
    answer: WeightPriceAnswerIn,
    now: () => Date,
  ): Promise<WeightPriceOut> {
    return this.definer(() =>
      this.runRetry("answerWeightPrice", actor, async (tx) => {
        try {
          const r = await tx.execute(
            // a total no database holds is simply not the one that waits
            sql`select core.answer_weight_price(${id}::uuid, ${answer.decision}, ${Math.min(answer.total_millimes, Number.MAX_SAFE_INTEGER)}::bigint, ${now().toISOString()}::timestamptz) as p`,
          );
          return weightPriceOf((r.rows as Raw[])[0]!.p)!;
        } catch (error) {
          if (pgCode(error) === "55000") {
            throw pgHint(error) === "quoteChanged"
              ? new ApiError("RULE_REFUSED", [{ name: "total_millimes", reason: "quoteChanged" }])
              : new ApiError("STATE_CONFLICT", [
                  {
                    name: "decision",
                    reason: pgHint(error) === "deliveryRunning" ? "deliveryRunning" : "notWaiting",
                  },
                ]);
          }
          throw error;
        }
      }),
    );
  }

  /** CMD-11: the stored order for `orderCopyOf`, under the RLS of the actor, like `get`. NOT_FOUND when it shows no order. */
  async copySource(actor: Actor, id: string): Promise<CopySource & Pick<EditStored, "status">> {
    return this.run(actor, (tx) => this.readEditable(tx, id));
  }

  /**
   * BO-04: the order whole, as `editOrder` merges the body into it (read after `core.lock_order` took the lock). CMD-11 reads it too,
   * without a lock; a worker may call it on a transaction of its own.
   */
  async readEditable(tx: Tx, id: string): Promise<EditStored & CopySource> {
    const r = (
      await tx.execute(sql`
        select o.status, o.created_at, o.payment_mode, o.owner_company_id is not null as company, o.service, o.total_millimes, o.lines,
               o.surcharges,
               o.address_unconfirmed, o.sender_name, o.sender_phone, o.pickup_slot_start, o.pickup_slot_end, o.delivery_slot_start, o.delivery_slot_end,
               o.delivery_instructions, o.content, o.fragile, o.packaging, o.declared_value_millimes, o.code_value_threshold_millimes,
               o.recipient_locale,
               coalesce(o.departure_zone_id, pa.zone_id) as departure_zone_id, coalesce(o.arrival_zone_id, ra.zone_id) as arrival_zone_id,
               pa.line as pa_line, pa.landmark as pa_landmark, public.ST_X(pa.location::public.geometry) as pa_x, public.ST_Y(pa.location::public.geometry) as pa_y,
               r.name as r_name, r.phone_e164 as r_phone,
               ra.line as ra_line, ra.landmark as ra_landmark, ra.landmark_by_recipient, public.ST_X(ra.location::public.geometry) as ra_x, public.ST_Y(ra.location::public.geometry) as ra_y,
               exists (select 1 from core.missions m where m.order_id = o.id and m.kind = 'pickup' and ${ACTIVE_MISSION} and m.end_reason is null) as mission_open
          from core.orders o
          left join core.addresses pa on pa.id = o.pickup_address_id
          left join core.recipients r on r.id = o.recipient_id
          left join core.addresses ra on ra.id = r.address_id
         where o.id = ${id}::uuid`)
    ).rows[0] as Raw | undefined;
    if (!r) throw new ApiError("NOT_FOUND");
    const parcels = (
      await tx.execute(
        sql`select size, weight_declared_g, cod_millimes from core.parcels where order_id = ${id}::uuid order by position nulls last, id`,
      )
    ).rows as Raw[];
    const pin = (x: unknown, y: unknown) =>
      x == null || y == null ? null : { x: Number(x), y: Number(y) };
    const slot = (a: unknown, b: unknown) =>
      a == null || b == null ? null : { start_at: iso(a), end_at: iso(b) };
    return {
      status: r.status as EditStored["status"],
      createdAt: new Date(r.created_at as string | Date),
      missionOpen: Boolean(r.mission_open),
      company: Boolean(r.company),
      paymentMode: r.payment_mode as EditStored["paymentMode"],
      service: r.service as EditStored["service"],
      totalMillimes: int(r.total_millimes),
      lines: (r.lines as EditStored["lines"] | null) ?? [],
      addressUnconfirmed: Boolean(r.address_unconfirmed),
      senderName: (r.sender_name as string | null) ?? "",
      landmarkByRecipient: Boolean(r.landmark_by_recipient),
      senderPhone: (r.sender_phone as string | null) ?? "",
      pickupSlot: slot(r.pickup_slot_start, r.pickup_slot_end)!,
      deliverySlot: slot(r.delivery_slot_start, r.delivery_slot_end),
      pickup: {
        text: r.pa_line as string,
        landmark: (r.pa_landmark as string | null) ?? "",
        pin: pin(r.pa_x, r.pa_y),
        zoneId: r.departure_zone_id as string,
      },
      recipient: {
        name: (r.r_name as string | null) ?? "",
        phone: (r.r_phone as string | null) ?? "",
        locale: r.recipient_locale as string,
        instructions: (r.delivery_instructions as string | null) ?? "",
        address: {
          text: r.ra_line as string,
          landmark: (r.ra_landmark as string | null) ?? "",
          pin: pin(r.ra_x, r.ra_y),
          zoneId: r.arrival_zone_id as string,
        },
      },
      parcelType: (parcels[0]?.size ?? "small") as EditStored["parcelType"],
      parcels: parcels.map((p) => ({
        weight_g: int(p.weight_declared_g),
        codMillimes: int(p.cod_millimes),
      })),
      content: (r.content as string | null) ?? "",
      declaredValueMillimes:
        r.declared_value_millimes == null ? null : int(r.declared_value_millimes),
      codeValueThresholdMillimes:
        r.code_value_threshold_millimes == null ? null : int(r.code_value_threshold_millimes),
      fragile: Boolean(r.fragile),
      packaging: Boolean(r.packaging),
      surcharges: r.surcharges as EditStored["surcharges"],
    };
  }

  async edit(
    actor: Actor,
    id: string,
    decide: (stored: EditStored, pricing: EditPricing, credit: EditCredit) => Promise<EditPlan>,
  ): Promise<OrderEditOut> {
    return this.definer(() =>
      this.runRetry("editOrder", actor, async (tx) => {
        // Same lock as the cancel: who asks (an active staff account of the four roles), the order, then its pickup missions.
        await this.lock(tx, id, "cancel");
        if (!this.priceService) throw new Error("OrdersRepo.edit needs the pricing service");
        const plan = await decide(
          await this.readEditable(tx, id),
          // R206: an edit re-prices on the grid the order was priced on.
          this.priceService.inTx(tx as never, id),
          async (amount, at) => creditRefusal(tx, await this.companyOf(tx, id), amount, at),
        );
        if (plan.write) await this.writeEdit(tx, actor, id, plan.write);
        return plan.result;
      }),
    );
  }

  private async companyOf(tx: Tx, id: string): Promise<string | null> {
    const r = await tx.execute(
      sql`select owner_company_id from core.orders where id = ${id}::uuid`,
    );
    return (r.rows[0] as { owner_company_id: string | null }).owner_company_id;
  }

  /** The writes of one edit, in the transaction that holds the lock: the parties, the order, the parcels, the SMS, the audit entry (R805). */
  private async writeEdit(tx: Tx, actor: Actor, id: string, w: EditWrite): Promise<void> {
    const place = (a: EditWrite["pickup"]) =>
      a
        ? JSON.stringify({
            line: a.text,
            landmark: a.landmark,
            x: a.pin?.x ?? null,
            y: a.pin?.y ?? null,
            zone_id: a.zoneId,
          })
        : null;
    const o = w.order;
    const fields = {
      service: o.service,
      sender_name: o.senderName,
      pickup_slot_start: o.pickupSlot.start_at,
      pickup_slot_end: o.pickupSlot.end_at,
      delivery_slot_start: o.deliverySlot?.start_at ?? null,
      delivery_slot_end: o.deliverySlot?.end_at ?? null,
      departure_zone_id: o.departureZoneId,
      arrival_zone_id: o.arrivalZoneId,
      address_unconfirmed: o.addressUnconfirmed,
      delivery_instructions: o.instructions,
      content: o.content,
      fragile: o.fragile,
      packaging: o.packaging,
      declared_value_millimes: o.declaredValueMillimes,
    };
    // A price input changed: the new lines and total, on the order's own grid (R206). Otherwise they stay as stored.
    const price = o.price
      ? {
          total_millimes: w.totalMillimes,
          lines: o.price.lines,
          null_lines: o.price.nullLines,
          price_list_valid_from: o.price.priceListValidFrom?.toISOString() ?? null,
          surcharges: o.price.surcharges,
        }
      : null;
    const parcels = w.parcels.map((p) => ({
      size: p.size,
      weight_g: p.weight_g,
      proof_level: p.proofLevel,
    }));
    // One definer writes all of it, and re-checks the role, the state and the pickup missions under its own lock (RV-01, RV-04, RV-21):
    // the app login has no right on these columns.
    await tx.execute(
      sql`select core.edit_order(${id}::uuid, ${w.at.toISOString()}::timestamptz, ${JSON.stringify(fields)}::jsonb,
            ${price ? JSON.stringify(price) : null}::jsonb, ${JSON.stringify(parcels)}::jsonb, ${place(w.pickup)}::jsonb, ${place(w.delivery)}::jsonb,
            ${w.recipient ? JSON.stringify(w.recipient) : null}::jsonb)`,
    );
    if (w.resendSms) {
      // The creation SMS again: the worker reads the new phone and the language of the order when it sends (R903, R105).
      await tx.execute(
        sql`insert into core.outbox (topic, payload)
              values ('sms.tracking', jsonb_build_object('template', 'tracking', 'order_id', ${id}::text, 'locale', (select recipient_locale from core.orders where id = ${id}::uuid)))`,
      );
    }
    // R805: the names of the fields and both totals, never a value that names a person.
    await tx.execute(
      sql`insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
          values (${actor.userId}::uuid, ${actor.role}, 'order.edit', 'order', ${id},
                  ${JSON.stringify({ changed: w.changed, previous_total_millimes: w.previousTotalMillimes, total_millimes: w.totalMillimes })}::jsonb)`,
    );
  }

  async confirm(
    actor: Actor,
    id: string,
    decide: (f: LockedOrder) => "replay" | "confirm",
    now: () => Date,
  ): Promise<OrderOut> {
    return this.definer(() =>
      this.runRetry("confirmOrder", actor, async (tx) => {
        if (decide(await this.lock(tx, id, "confirm")) === "confirm") {
          await tx.execute(
            sql`select core.confirm_order(${id}::uuid, ${now().toISOString()}::timestamptz)`,
          );
        }
        return stripCursor((await this.read(tx, sql`o.id = ${id}::uuid`))[0]!);
      }),
    );
  }

  /** The refusals of the definers, as the API's own: not found, not allowed, a lost race (the state moved). */
  private async definer<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      throw definerErrorOf(error) ?? error;
    }
  }

  /** SUI-02: the definer answers null for an unknown, expired or closed link (one answer for all three). SUI-03: with what the page adds. */
  async recipientLink(tokenHash: string, at: Date): Promise<RecipientLinkRaw | null> {
    return this.run(null, (tx) => this.linkFacts(tx, tokenHash, at));
  }

  /** SUI-06 (0151): null for a dead link, as `recipientLink`. */
  async recipientDriver(tokenHash: string, at: Date): Promise<RecipientDriverOut | null> {
    return this.run(null, async (tx) => {
      const r = await tx.execute(
        sql`select core.recipient_driver(${tokenHash}, ${at.toISOString()}::timestamptz,
              ${PROVISIONAL.driverViewMaxAccuracyM}::double precision) as d`,
      );
      const d = (r.rows as Raw[])[0]?.d ?? null;
      // SUI-08: the recipient's link has no call
      return d === null ? null : ({ ...(d as object), can_call: false } as RecipientDriverOut);
    });
  }

  private async linkFacts(tx: Tx, tokenHash: string, at: Date): Promise<RecipientLinkRaw | null> {
    const r = await tx.execute(
      sql`select core.recipient_link_view(${tokenHash}, ${at}::timestamptz) as v, core.recipient_link_extra(${tokenHash}, ${at}::timestamptz) as x, core.recipient_rating(${tokenHash}, ${at}::timestamptz) as g, gestion.recipient_cash_receipts(${tokenHash}, ${at}::timestamptz) as c`,
    );
    const row = (r.rows as Raw[])[0];
    const view = (row?.v as RecipientLinkRaw | null) ?? null;
    if (!view) return null;
    return {
      ...view,
      extra: (row?.x as RecipientLinkRaw["extra"]) ?? undefined,
      rating: (row?.g as RecipientLinkRaw["rating"]) ?? null,
      cash_receipts: (row?.c as RecipientLinkRaw["cash_receipts"]) ?? [],
    };
  }

  /** SUI-03: the lock, the read, the decision (a throw rolls back), the writes, the read again: one transaction. */
  async recipientLinkUpdate(
    tokenHash: string,
    at: Date,
    decide: (current: RecipientLinkRaw) => RecipientLinkWrite,
  ): Promise<RecipientLinkRaw | null> {
    return this.run(null, async (tx) => {
      const locked = (
        await tx.execute(
          sql`select core.recipient_link_lock(${tokenHash}, ${at}::timestamptz) as ok`,
        )
      ).rows as Raw[];
      if (locked[0]?.ok !== true) return null;
      const current = await this.linkFacts(tx, tokenHash, at);
      if (!current) return null;
      const w = decide(current);
      const apply = !!(w.locale || w.landmark !== null || w.position || w.slot);
      if (!apply && w.rating === null) return current;
      if (apply)
        await tx.execute(
          sql`select core.recipient_link_apply(${tokenHash}, ${at}::timestamptz, ${w.locale}, ${w.landmark},
                ${w.position ? JSON.stringify(w.position) : null}::jsonb, ${w.slot?.start_at ?? null}::timestamptz,
                ${w.slot?.end_at ?? null}::timestamptz)`,
        );
      // ESP-07 (0145): checked last; a refusal rolls the other changes back.
      if (w.rating !== null) {
        const rated = (
          await tx.execute(
            sql`select core.recipient_rate(${tokenHash}, ${at}::timestamptz, ${w.rating}::integer) as r`,
          )
        ).rows as Raw[];
        if (rated[0]?.r !== "ok")
          throw new ApiError("STATE_CONFLICT", [{ name: "rating", reason: String(rated[0]?.r) }]);
      }
      return this.linkFacts(tx, tokenHash, at);
    });
  }

  async tracking(number: string, locale: "fr" | "ar" | "en"): Promise<TrackingOut | null> {
    return this.run(null, async (tx) => {
      const r = await tx.execute(sql`select core.tracking(${number}, ${locale}) as t`);
      return ((r.rows as Raw[])[0]?.t as TrackingOut | null) ?? null;
    });
  }
}

const stripCursor = ({ cursor: _cursor, ...order }: OrderOut & { cursor: string }): OrderOut =>
  order;

function pickupSlot(r: Raw): OrderOut["pickup_slot"] {
  if (r.pickup_slot_start == null || r.pickup_slot_end == null) {
    // RV-28: a row from before 0011 has no window. The read fails with the standard body and says which order (the id only), as F1 of 120a does.
    new Logger("orders").error(
      `the order ${String(r.id)} has no pickup window (made before 0011): the read cannot answer for it`,
    );
    throw new ApiError("INTERNAL_ERROR");
  }
  return { start_at: iso(r.pickup_slot_start), end_at: iso(r.pickup_slot_end) };
}

/** R204 R207: the surcharges of an order by name, only when they are what its `surcharge` line says; else none, and the line stands alone. */
export function namedSurcharges(
  stored: OrderOut["surcharges"] | null,
  lines: OrderOut["lines"],
): NonNullable<OrderOut["surcharges"]> {
  const line = lines.find((l) => l.kind === "surcharge")?.millimes;
  const list = stored ?? [];
  return list.reduce((sum, s) => sum + s.millimes, 0) === line ? list : [];
}

/** CMD-06: the delivery window of a `scheduled` order. */
function deliverySlot(r: Raw): OrderOut["delivery_slot"] {
  if (r.service !== "scheduled" || r.delivery_slot_start == null || r.delivery_slot_end == null)
    return null;
  return { start_at: iso(r.delivery_slot_start), end_at: iso(r.delivery_slot_end) };
}

/** The contract's WeightPrice from the JSON of `core.weight_price_of` (its times carry an offset). */
export function weightPriceOf(json: unknown): WeightPriceOut | null {
  const p = json as Raw | null | undefined;
  if (!p) return null;
  return {
    status: p.status as WeightPriceOut["status"],
    previous_total_millimes: int(p.previous_total_millimes),
    total_millimes: int(p.total_millimes),
    asked_at: iso(p.asked_at),
    answered_at: p.answered_at == null ? null : iso(p.answered_at),
  };
}

/** The contract's Order from a row and its parcels. The money is integer millimes. */
export function toOrder(
  r: Raw,
  parcels: Raw[],
  proofAt: Map<string, string>,
  cancel_option: OrderOut["cancel_option"],
): OrderOut {
  const zone = (id: unknown, name: unknown) => ({
    zone_id: id as string,
    zone_name: (name as string | null) ?? "",
  });
  return {
    id: r.id as string,
    tracking_number: r.tracking_number as string,
    status: r.status as OrderOut["status"],
    service: r.service as OrderOut["service"],
    payment_mode: r.payment_mode as OrderOut["payment_mode"],
    freight_payer: r.freight_payer as OrderOut["freight_payer"],
    total_millimes: int(r.total_millimes),
    weight_price: weightPriceOf(r.weight_price),
    promo_code: (r.promo_code as string | null) ?? null,
    lines: (r.lines as OrderOut["lines"] | null) ?? [],
    surcharges: namedSurcharges(
      r.surcharges as OrderOut["surcharges"] | null,
      (r.lines as OrderOut["lines"] | null) ?? [],
    ),
    created_at: iso(r.created_at),
    eta_at: r.eta_at == null ? null : iso(r.eta_at),
    eta_from: r.eta_from == null ? null : iso(r.eta_from),
    address_unconfirmed: Boolean(r.address_unconfirmed),
    departure: zone(r.departure_zone_id, r.departure_zone_name),
    arrival: zone(r.arrival_zone_id, r.arrival_zone_name),
    // Every order the API creates has its window (0011 orders_pickup_slot); a row from before 0011 has none: an error, not a made-up window.
    pickup_slot: pickupSlot(r),
    delivery_slot: deliverySlot(r),
    sender: {
      name: (r.sender_name as string | null) ?? null,
      phone: (r.sender_phone as string | null) ?? null,
      address: (r.pickup_line as string | null) ?? null,
      city: (r.departure_zone_name as string | null) ?? null,
    },
    recipient: {
      name: (r.recipient_name as string | null) ?? null,
      phone: (r.recipient_phone as string | null) ?? null,
      address: (r.recipient_line as string | null) ?? null,
      city: (r.arrival_zone_name as string | null) ?? null,
    },
    parcels: parcels.map((p, i) => ({
      id: p.id as string,
      index: p.position == null ? i + 1 : int(p.position),
      barcode: (p.barcode as string | null) ?? "",
      type: p.size as OrderOut["parcels"][number]["type"],
      weight_declared_g: int(p.weight_declared_g),
      weight_measured_g: p.weight_measured_g == null ? null : int(p.weight_measured_g),
      weight_tolerance_g: weightToleranceG(int(p.weight_declared_g), toleranceRuleOf(r)),
      proof_level: p.proof_level as OrderOut["parcels"][number]["proof_level"],
      proof_at: proofAt.get(p.id as string) ?? null,
      status: p.status as OrderOut["parcels"][number]["status"],
      attempts: int(p.attempts),
      cod_millimes: int(p.cod_millimes),
    })),
    // GH-187 (review S1): the cash still to collect, so a `canceled` parcel does not count (its own cod_millimes keeps the amount set
    // at order time). A canceled order answers 0.
    cod_total_millimes: parcels.reduce(
      (sum, p) => (p.status === "canceled" ? sum : sum + int(p.cod_millimes)),
      0,
    ),
    loss_reported: parcels.some((p) => p.status === "lost"),
    delivery_failed: parcels.some((p) => p.status === "delivery_failed"),
    cancel: r.canceled_at
      ? {
          at: iso(r.canceled_at),
          fee: r.cancel_fee as NonNullable<OrderOut["cancel"]>["fee"],
          // the amount stored when it was canceled (set exactly when the fee applied, 0012), never the setting of now
          fee_millimes:
            r.cancel_fee === "applies" && r.cancel_fee_millimes != null
              ? int(r.cancel_fee_millimes)
              : null,
        }
      : null,
    cancel_option,
    fragile: Boolean(r.fragile),
  };
}
