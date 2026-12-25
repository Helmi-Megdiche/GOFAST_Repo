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
import { orderBodyOf, usableCopy } from "./recurring-body.ts";
import { RecurringGone, type RecurringOut, type RecurringRepo } from "./recurring.repo.ts";

export type RecurringCreateIn = components["schemas"]["RecurringOrderCreate"];
export type RecurringDetailOut = components["schemas"]["RecurringOrderDetail"];
export type RecurringDayOrderIn = components["schemas"]["RecurringDayOrder"];

/** R202: one day of one recurring order makes one order at most. */
export const recurringScope = (id: string, day: string): string => `recurring:${id}:${day}`;

const refuse = (name: string, reason: string) => new ApiError("RULE_REFUSED", [{ name, reason }]);
const conflict = (name: string, reason: string) =>
  new ApiError("STATE_CONFLICT", [{ name, reason }]);

/** CMD-11, R205: the recurring orders of a customer. The worker makes the orders (recurring-orders-job.ts). */
export class RecurringService {
  constructor(
    private readonly d: {
      repo: RecurringRepo;
      orders: Pick<OrdersService, "check" | "create" | "findCreated">;
      port: Pick<OrdersPort, "copySource" | "readQuote">;
      now?: () => Date;
    },
  ) {}

  private now(): Date {
    return this.d.now?.() ?? new Date();
  }

  async list(actor: Actor): Promise<{ items: RecurringOut[] }> {
    return { items: await this.d.repo.list(actor, this.now()) };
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
    if (!FINAL_ORDER_STATES.includes(source.status))
      throw refuse("source_order_id", "notFinished");
    if (source.service === "scheduled") throw refuse("service", "notRepeatable");
    if (body.pickup_end <= body.pickup_start) throw refuse("pickup_end", "slotInvalid");
    const tooMany = () => refuse("recurring_orders", "tooMany");
    if ((await this.d.repo.liveCount(actor)) >= RECURRING_MAX) throw tooMany();

    const at = this.now();
    const weekdays = [...body.weekdays].sort((a, b) => a - b);
    const schedule = { weekdays, pickupStart: body.pickup_start, pickupEnd: body.pickup_end };
    const first = nextRecurringDay(schedule, at.getTime());
    const terms = {
      paymentMode: body.payment_mode,
      freightPayerAccepted: body.freight_payer_accepted ?? false,
    };
    await this.d.orders.check(
      actor,
      orderBodyOf(usableCopy(source), terms, first, {
        id: body.quote_id,
        totalMillimes: body.accepted_total_millimes,
      }),
    );
    // the fees announced with that quote are part of the yes (R205)
    const quote = await this.d.port.readQuote(actor, body.quote_id);
    if (!quote) throw new ApiError("NOT_FOUND");
    const id = await this.d.repo.insert(
      actor,
      {
        sourceOrderId: body.source_order_id,
        ...schedule,
        ...terms,
        agreed: {
          totalMillimes: quote.totalMillimes,
          retryFeeMillimes: quote.announcedFees.retry_fee_millimes,
          returnFeeMillimes: quote.announcedFees.return_fee_millimes,
          travelFeeMillimes: quote.announcedFees.travel_fee_millimes,
        },
        next: first,
        at,
      },
      RECURRING_MAX,
    );
    if (!id) throw tooMany();
    return this.d.repo.view(actor, id, at);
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
  async order(
    actor: Actor,
    id: string,
    day: string,
    body: RecurringDayOrderIn,
  ): Promise<OrderOut> {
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
      return await this.d.orders.create(
        actor,
        orderBodyOf(usableCopy(source), r, window, {
          id: body.quote_id,
          totalMillimes: body.accepted_total_millimes,
        }),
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
