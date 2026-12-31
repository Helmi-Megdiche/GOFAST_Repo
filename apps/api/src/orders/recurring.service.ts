import type { components } from "@fastgo/contract";
import {
  FINAL_ORDER_STATES,
  isStorableTimestamp,
  nextRecurringDay,
  RECURRING_MAX,
} from "@fastgo/domain";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import type { OrderOut, OrdersPort, OrdersService } from "./orders.service.ts";
import { orderCopyOf } from "./order-copy.ts";
import { orderBodyOf, usableCopy, verifiedPhone } from "./recurring-body.ts";
import { CONFIRM_ROLES, isStaffRole } from "./staff-search.ts";
import {
  agreedOf,
  RecurringGone,
  type RecurringOut,
  type RecurringRepo,
} from "./recurring.repo.ts";

export type RecurringCreateIn = components["schemas"]["RecurringOrderCreate"];
export type RecurringDetailOut = components["schemas"]["RecurringOrderDetail"];
export type RecurringDayOrderIn = components["schemas"]["RecurringDayOrder"];

/** R202: one day of one recurring order makes one order at most. */
export const recurringScope = (id: string, day: string): string => `recurring:${id}:${day}`;

const refuse = (name: string, reason: string) => new ApiError("RULE_REFUSED", [{ name, reason }]);
const conflict = (name: string, reason: string) =>
  new ApiError("STATE_CONFLICT", [{ name, reason }]);
/** R205: the next days are priced with no code, so a price with one is never agreed to. */
const promoRefused = () => refuse("promo_code", "notRepeatable");

/** DR02, DR14: the refusals that tell a customer's debts, credit or contract. */
const DEBT_REASONS: ReadonlySet<string> = new Set([
  "returnFeeDue",
  "invoiceOverdue",
  "creditLimitExceeded",
  "contractRequired",
]);
const masked = <T extends string | null>(reason: T) =>
  reason !== null && DEBT_REASONS.has(reason) ? "paymentRefused" : reason;
const withoutDebts = (r: RecurringOut): RecurringOut => ({
  ...r,
  waiting: r.waiting.map((d) => ({ ...d, reason: masked(d.reason) })),
  recent_days: r.recent_days.map((d) => ({ ...d, reason: masked(d.reason) })),
});

/** CMD-11, R205: the recurring orders of a customer. The worker makes the orders (recurring-orders-job.ts). */
export class RecurringService {
  constructor(
    private readonly d: {
      repo: RecurringRepo;
      orders: Pick<OrdersService, "check" | "create" | "findCreated">;
      port: Pick<OrdersPort, "copySource" | "readQuote" | "readAccount">;
      now?: () => Date;
    },
  ) {}

  private now(): Date {
    return this.d.now?.() ?? new Date();
  }

  /** A customer lists their own; BO-10, DR03: staff list those of the one customer they name. */
  async list(actor: Actor, customerRecordId?: string): Promise<{ items: RecurringOut[] }> {
    const staff = isStaffRole(actor.role);
    if (staff !== (customerRecordId !== undefined))
      throw new ApiError("VALIDATION_FAILED", [
        { name: "customer_record_id", reason: staff ? "required" : "staffOnly" },
      ]);
    const items = await this.d.repo.list(actor, this.now(), customerRecordId);
    return { items: staff && !CONFIRM_ROLES.has(actor.role) ? items.map(withoutDebts) : items };
  }

  async get(actor: Actor, id: string): Promise<RecurringDetailOut> {
    const view = await this.d.repo.view(actor, id, this.now());
    const source = await this.d.port.copySource(actor, view.source_order_id);
    // not `usableCopy`: a source erased since is still shown
    return { ...view, copy: orderCopyOf(source) };
  }

  /** Every refusal of `createOrder` for the first day; no order is made here. */
  async create(actor: Actor, body: RecurringCreateIn): Promise<RecurringOut> {
    const source = await this.d.port.copySource(actor, body.source_order_id);
    if (!FINAL_ORDER_STATES.includes(source.status)) throw refuse("source_order_id", "notFinished");
    if (source.service === "scheduled") throw refuse("service", "notRepeatable");
    if (body.pickup_end <= body.pickup_start) throw refuse("pickup_end", "slotInvalid");
    const at = this.now();
    const weekdays = [...body.weekdays].sort((a, b) => a - b);
    const schedule = { weekdays, pickupStart: body.pickup_start, pickupEnd: body.pickup_end };
    // before the quote is looked at: a creation done again after its answer was lost says so, whatever its quote became
    const taken = await this.d.repo.taken(
      actor,
      { sourceOrderId: body.source_order_id, ...schedule },
      RECURRING_MAX,
    );
    if (taken) throw refuse("recurring_orders", taken);

    const phone = verifiedPhone(await this.d.port.readAccount(actor));
    // the fees announced with that quote are part of the yes (R205)
    const quote = await this.d.port.readQuote(actor, body.quote_id);
    if (quote?.promo) throw promoRefused();
    const first = nextRecurringDay(schedule, at.getTime());
    const terms = {
      paymentMode: body.payment_mode,
      freightPayerAccepted: body.freight_payer_accepted ?? false,
    };
    await this.d.orders.check(
      actor,
      orderBodyOf(
        usableCopy(source),
        terms,
        first,
        { id: body.quote_id, totalMillimes: body.accepted_total_millimes },
        phone,
      ),
      // the caps of a new account are asked when an order is placed (SEC3)
      { placesNone: true },
    );
    if (!quote) throw new ApiError("NOT_FOUND");
    const made = await this.d.repo.insert(
      actor,
      {
        sourceOrderId: body.source_order_id,
        ...schedule,
        ...terms,
        agreed: agreedOf(quote.totalMillimes, quote.announcedFees),
        next: first,
        at,
      },
      RECURRING_MAX,
    );
    if ("refused" in made) throw refuse("recurring_orders", made.refused);
    return this.d.repo.view(actor, made.id, at);
  }

  async stop(actor: Actor, id: string): Promise<RecurringOut> {
    const at = this.now();
    await this.d.repo.stop(actor, id, at);
    return this.d.repo.view(actor, id, at);
  }

  async skip(actor: Actor, id: string, day: string): Promise<RecurringOut> {
    const at = this.now();
    await this.d.repo.skip(actor, id, known(day), at);
    return this.d.repo.view(actor, id, at);
  }

  /** The customer's yes to a waiting day, on a fresh quote. A day already ordered answers its order, whatever the quote sent. */
  async order(actor: Actor, id: string, day: string, body: RecurringDayOrderIn): Promise<OrderOut> {
    const r = await this.d.repo.row(actor, id);
    if (!r) throw new ApiError("NOT_FOUND");
    const scope = recurringScope(id, known(day));
    const made = async () =>
      (await this.d.repo.day(actor, id, day))?.state === "ordered"
        ? this.d.orders.findCreated(actor, scope)
        : null;
    const already = await made();
    if (already) return already;
    if (r.stopped) throw conflict("recurring_order", "stopped");
    const row = await this.d.repo.day(actor, id, day);
    if (!row && day !== r.next.day) throw new ApiError("NOT_FOUND");
    if (row?.state !== "waiting" || row.startAt <= this.now()) throw conflict("day", "notWaiting");
    const source = await this.d.port.copySource(actor, r.sourceOrderId);
    const window = { day, startAt: row.startAt.toISOString(), endAt: row.endAt.toISOString() };
    try {
      const phone = verifiedPhone(await this.d.port.readAccount(actor));
      if ((await this.d.port.readQuote(actor, body.quote_id))?.promo) throw promoRefused();
      return await this.d.orders.create(
        actor,
        orderBodyOf(
          usableCopy(source),
          // R607: accepted again with the new price, never taken from the creation
          {
            paymentMode: r.paymentMode,
            freightPayerAccepted: body.freight_payer_accepted ?? false,
          },
          window,
          { id: body.quote_id, totalMillimes: body.accepted_total_millimes },
          phone,
        ),
        { scope, recurring: { id, day, agree: true } },
      );
    } catch (error) {
      // another call, or the worker, made it meanwhile: that order is the answer (R202)
      const done = await made();
      if (done) return done;
      throw error instanceof RecurringGone ? error.toApiError() : error;
    }
  }
}

/** A day the database can store ("0000-01-01" passes the contract's format). */
function known(day: string): string {
  if (!isStorableTimestamp(`${day}T00:00:00Z`)) throw new ApiError("NOT_FOUND");
  return day;
}
