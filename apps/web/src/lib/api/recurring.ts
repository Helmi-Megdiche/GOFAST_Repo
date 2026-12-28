import type { components } from "@fastgo/contract";
import { isValidTrackingCode, normalizeTrackingCode } from "@fastgo/domain";
import { CLOSED_ACCOUNT_NAME } from "../data/order-model";
import type { RecurringPort, RecurringView, RecurringWrite } from "../data/ports";
import type { createApiClient } from "./client";
import { AuthRequiredError, ServerError, asErrorBody, traceIdOf } from "./errors";
import { copyOf, fail } from "./orders-read";

type ApiRecurring = components["schemas"]["RecurringOrder"];

const windowOf = (w: components["schemas"]["RecurringWindow"]) => ({
  day: w.day,
  startAt: w.start_at,
  endAt: w.end_at,
});

const viewOf = (row: ApiRecurring): RecurringView => ({
  id: row.id,
  trackingNumber: row.tracking_number,
  recipientName: row.recipient_name || CLOSED_ACCOUNT_NAME,
  weekdays: row.weekdays,
  pickupStart: row.pickup_start,
  pickupEnd: row.pickup_end,
  service: row.service,
  paymentMode: row.payment_mode,
  agreedTotalMillimes: row.agreed_total_millimes,
  agreedFees: {
    retryFeeMillimes: row.agreed_fees.retry_fee_millimes,
    returnFeeMillimes: row.agreed_fees.return_fee_millimes,
    travelFeeMillimes: row.agreed_fees.travel_fee_millimes,
  },
  nextDay: row.next_day ? windowOf(row.next_day) : null,
  waiting: row.waiting.map((w) => ({ ...windowOf(w), reason: w.reason })),
  recentDays: row.recent_days.map((d) => ({
    day: d.day,
    startAt: d.start_at,
    state: d.state,
    reason: d.reason,
    trackingNumber: d.tracking_number,
  })),
  stopped: row.stopped_at !== null,
});

/** Reasons that say the quote is not the price any more: a new one is asked, nothing was written. */
const REQUOTE = new Set(["quoteChanged", "addressMismatch"]);

/**
 * A write that was refused: nothing was written. A 5xx or a 429 may hide a write, so it throws and
 * the same key is kept (R202). `gone`: what a 404 means for this call.
 */
function refused(status: number, error: unknown, gone: "requote" | "conflict") {
  if (status === 401) throw new AuthRequiredError();
  if (status === 410) return { status: "requote" } as const;
  if (status === 404) return { status: gone } as const;
  // "busy": the first call with this key is still running; its answer is not known yet (R202).
  const busy = asErrorBody(error)?.error.fields.some((field) => field.reason === "busy");
  if (status === 409 && !busy) return { status: "conflict" } as const;
  if (status === 422) {
    // `notRepeatable` alone is the service's; on the promo code it is said in its own words
    const reasons =
      asErrorBody(error)?.error.fields.map((field) =>
        field.name === "promo_code" && field.reason === "notRepeatable"
          ? "promoNotRepeatable"
          : field.reason,
      ) ?? [];
    if (reasons.some((reason) => REQUOTE.has(reason))) return { status: "requote" } as const;
    return { status: "refused", reason: reasons[0] ?? "unknown" } as const;
  }
  if (status === 400 || status === 403) return { status: "refused", reason: "unknown" } as const;
  throw new ServerError(traceIdOf(error));
}

const done: RecurringWrite<null> = { status: "ok", value: null };

/** CMD-11: the recurring orders on the real API. Personal data: nothing is kept here (RV-28). */
export function createApiRecurring(client: ReturnType<typeof createApiClient>): RecurringPort {
  return {
    async list() {
      const { data, error, response } = await client.GET("/v1/recurring-orders", {
        cache: "no-store",
      });
      if (!response.ok || !data) fail(response.status, error);
      return data.items.map(viewOf);
    },

    async getCopy(_session, id) {
      const { data, error, response } = await client.GET("/v1/recurring-orders/{id}", {
        params: { path: { id } },
        cache: "no-store",
      });
      if (!response.ok || !data) fail(response.status, error);
      return copyOf(data.copy);
    },

    async getSource(_session, code) {
      if (!isValidTrackingCode(code)) return { status: "notFound" };
      const tracking = normalizeTrackingCode(code);
      const list = await client.GET("/v1/orders", { params: { query: { tracking, limit: 1 } } });
      if (!list.response.ok || !list.data) fail(list.response.status, list.error);
      // The row must carry the number asked for (RV-32).
      const order = list.data.items.find((o) => o.tracking_number === tracking);
      if (!order) return { status: "notFound" };
      const { data, error, response } = await client.GET("/v1/orders/{id}/copy", {
        params: { path: { id: order.id } },
      });
      if (response.status === 404) return { status: "notFound" };
      if (!response.ok || !data) fail(response.status, error);
      return {
        status: "found",
        source: { orderId: order.id, status: order.status, copy: copyOf(data) },
      };
    },

    async create(_session, input, key) {
      const { error, response } = await client.POST("/v1/recurring-orders", {
        params: { header: { "Idempotency-Key": key } },
        body: {
          source_order_id: input.sourceOrderId,
          weekdays: input.weekdays,
          pickup_start: input.pickupStart,
          pickup_end: input.pickupEnd,
          payment_mode: input.paymentMode,
          freight_payer_accepted: input.freightPayerAccepted,
          quote_id: input.quoteId,
          accepted_total_millimes: input.acceptedTotalMillimes,
          terms_accepted: true,
        },
      });
      return response.ok ? done : refused(response.status, error, "requote");
    },

    async stop(_session, id) {
      const { error, response } = await client.POST("/v1/recurring-orders/{id}/stop", {
        params: { path: { id } },
      });
      return response.ok ? done : refused(response.status, error, "conflict");
    },

    async skip(_session, id, day) {
      const { error, response } = await client.POST("/v1/recurring-orders/{id}/days/{day}/skip", {
        params: { path: { id, day } },
      });
      return response.ok ? done : refused(response.status, error, "conflict");
    },

    async orderDay(_session, id, day, price, key) {
      const { data, error, response } = await client.POST(
        "/v1/recurring-orders/{id}/days/{day}/order",
        {
          params: { path: { id, day }, header: { "Idempotency-Key": key } },
          body: {
            quote_id: price.quoteId,
            accepted_total_millimes: price.acceptedTotalMillimes,
            freight_payer_accepted: price.freightPayerAccepted,
          },
        },
      );
      // #733: past the orders of the day. The limit is checked before anything is written.
      if (response.status === 429) return { status: "refused", reason: "dailyLimit" };
      return response.ok && data
        ? { status: "ok", value: data.tracking_number }
        : refused(response.status, error, "requote");
    },
  };
}
