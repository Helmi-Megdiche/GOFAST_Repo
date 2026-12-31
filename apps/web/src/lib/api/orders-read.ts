import type { CallResult } from "@/lib/data/call";
import { returningCount } from "@/lib/order/progress";
import { NEWS_ORDERS, newsOf } from "../data/news";
import { exceedsWeightTolerance, isValidTrackingCode, normalizeTrackingCode } from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import type { components } from "@fastgo/contract";
import {
  type OrderDetail,
  type OrderDetailResult,
  type TimelineEntry,
} from "../data/account-orders";
import { CLOSED_ACCOUNT_NAME } from "../data/order-model";
import type { CancelResult } from "../data/cancel";
import type { CashReceipt } from "../data/cash-receipts";
import {
  acceptanceOf,
  sameAcceptance,
  type CancelOffer,
  type CancelRecord,
} from "../data/cancel-option";
import type { OrderCopyView, OrdersPort } from "../data/ports";
import { buildOrdersPage, periodOf, trackingSearched, type OrderRow } from "../data/orders-page";
import type {
  RecipientLinkResult,
  RecipientLinkUpdate,
  RecipientLinkView,
  RecipientUpdateResult,
} from "../data/recipient-links";
import type { OrderRatingView } from "../data/rating";
import { NO_DRIVER, type DeliveryDriverView } from "../data/delivery-driver";
import type { TrackingResult } from "../data/tracking";
import { NO_CHAT, type OrderChatView, type SendChatResult } from "../data/chat";
import type { createApiClient } from "./client";
import { AuthRequiredError, NetworkError, ServerError, asErrorBody, traceIdOf } from "./errors";

type Client = ReturnType<typeof createApiClient>;
type ApiOrder = components["schemas"]["Order"];
type ApiTracking = components["schemas"]["PublicTracking"];

/** A cancel refused for its fee names one of these (RV-05, #152): read the order, ask again. */
const FEE_FIELDS = new Set(["accepted_fee", "accepted_fee_millimes"]);

/** Rows asked per page: the client space filters and pages locally (shared with the mock). */
const PAGE = 100;
/** A stop for a cursor that never ends. 100 pages of 100 is 10 000 orders. */
const MAX_PAGES = 100;

/** 401 means the session is gone; every other refusal has no message of its own here. */
export function fail(status: number, error: unknown): never {
  if (status === 401) throw new AuthRequiredError();
  throw new ServerError(traceIdOf(error));
}

export const rowOf = (order: ApiOrder): OrderRow => ({
  code: order.tracking_number,
  recipientName: order.recipient.name ?? CLOSED_ACCOUNT_NAME,
  service: order.service,
  status: order.status,
  createdAt: order.created_at,
  totalMillimes: order.total_millimes,
  codTotalMillimes: order.cod_total_millimes,
  ...(order.weight_price?.status === "pending" ? { priceToAnswer: true } : {}),
  ...(order.delivery_failed || order.parcels.some((p) => p.status === "delivery_failed")
    ? { deliveryFailed: true }
    : {}),
  returning: returningCount(order.parcels.map((p) => p.status)),
});

/** Every page of the list, or of the orders in `status` only, or of those created `from` to `to`. */
export async function listAll(
  client: Client,
  status?: ApiOrder["status"][],
  range?: { from: string; to: string },
  filter?: { weight_price: "pending" } | { parcel_status: "delivery_failed" },
): Promise<ApiOrder[]> {
  const all: ApiOrder[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < MAX_PAGES; i += 1) {
    const { data, error, response } = await client.GET("/v1/orders", {
      params: {
        query: { status, limit: PAGE, ...range, ...filter, ...(cursor ? { cursor } : {}) },
      },
    });
    if (!response.ok || !data) fail(response.status, error);
    all.push(...data.items);
    if (!data.next_cursor) return all;
    cursor = data.next_cursor;
  }
  // A list that never ends is an error: a silently cut list would hide orders.
  throw new ServerError(null);
}

/** The order that carries this tracking number (normalized), if the account may see it. */
async function findByTracking(client: Client, tracking: string): Promise<ApiOrder | undefined> {
  const { data, error, response } = await client.GET("/v1/orders", {
    params: { query: { tracking, limit: 1 } },
  });
  if (!response.ok || !data) fail(response.status, error);
  // The row must carry the number asked for (RV-32): a lost filter would answer another order.
  return data.items.find((o) => o.tracking_number === tracking);
}

/** The API addresses an order by id; the screens by tracking number. */
async function idOf(client: Client, code: string): Promise<string | null> {
  // A malformed number is "not found" (the API would answer 400, which is not a server fault).
  if (!isValidTrackingCode(code)) return null;
  return (await findByTracking(client, normalizeTrackingCode(code)))?.id ?? null;
}

async function readOrder(client: Client, id: string): Promise<ApiOrder | null> {
  const { data, error, response } = await client.GET("/v1/orders/{id}", {
    params: { path: { id } },
  });
  if (response.status === 404) return null;
  if (!response.ok || !data) fail(response.status, error);
  return data;
}

async function readHistory(client: Client, code: string): Promise<ApiTracking> {
  const { data, error, response } = await client.GET("/v1/tracking/{number}", {
    params: { path: { number: code } },
  });
  if (!response.ok || !data) fail(response.status, error);
  return data;
}

/**
 * What a cancel would do now, as the server says it (CMD-08, R212): never guessed from the status.
 * A fee with no amount breaks the contract. An option the web does not know offers no cancel.
 */
function offerOf({
  option,
  fee_millimes,
  travel_fees_millimes,
}: ApiOrder["cancel_option"]): CancelOffer {
  // Optional in the contract: a missing value is unknown, never 0 (RV-28).
  const travelFeesMillimes = travel_fees_millimes ?? null;
  switch (option) {
    case "withFee":
      if (typeof fee_millimes !== "number") throw new ServerError(null);
      return { option, feeMillimes: fee_millimes, travelFeesMillimes };
    case "mayHaveFee":
    case "free":
      return { option, travelFeesMillimes };
    case "claimOnly":
      return { option };
    default:
      return { option: "none" };
  }
}

/** The stored record of a cancel: the amount charged then, never the setting of now. */
function recordOf({
  cancel,
  cancel_option,
}: Pick<ApiOrder, "cancel" | "cancel_option">): CancelRecord | null {
  if (!cancel) return null;
  const travelFeesMillimes = cancel_option.travel_fees_millimes ?? null;
  const { at, fee, fee_millimes } = cancel;
  if (fee !== "applies") return { at, fee, feeMillimes: null, travelFeesMillimes };
  if (typeof fee_millimes !== "number") throw new ServerError(null);
  return { at, fee, feeMillimes: fee_millimes, travelFeesMillimes };
}

type ApiProof = components["schemas"]["OrderProof"];

/**
 * SUI-05: the proofs of the handed over parcels, or null when they could not be read: the order still
 * shows and the screen offers to retry. A 401 stays the sign-in signal, as for the other reads.
 */
async function readProofs(client: Client, id: string): Promise<ApiProof[] | null> {
  try {
    const { data, error, response } = await client.GET("/v1/orders/{id}/proofs", {
      params: { path: { id } },
    });
    if (response.status === 401) fail(response.status, error);
    return response.ok && data ? data.items : null;
  } catch (e) {
    if (e instanceof AuthRequiredError) throw e;
    return null;
  }
}

function proofOf(proof: ApiProof): NonNullable<OrderDetail["parcels"][number]["proof"]> {
  return {
    capturedAt: proof.captured_at,
    codeVerified: proof.code_verified,
    // Same origin: the session cookie goes with the image request.
    images: proof.images.map((i) => ({ kind: i.kind, src: `/v1/proofs/${i.id}/image` })),
  };
}

type ApiCashReceipt = components["schemas"]["PaidCashReceipt"];

function cashReceiptOf(receipt: ApiCashReceipt): CashReceipt {
  return {
    paidBy: receipt.paid_by,
    amountMillimes: receipt.amount_millimes,
    freightMillimes: receipt.freight_millimes,
    codMillimes: receipt.cod_millimes,
    paidAtUtc: receipt.paid_at,
  };
}

/** LIV-08: like the proofs; null when they could not be read, and the order then offers to retry. */
async function readCashReceipts(client: Client, id: string): Promise<CashReceipt[] | null> {
  try {
    const { data, error, response } = await client.GET("/v1/orders/{id}/cash-receipts", {
      params: { path: { id } },
    });
    if (response.status === 401) fail(response.status, error);
    return response.ok && data ? data.items.map(cashReceiptOf) : null;
  } catch (e) {
    if (e instanceof AuthRequiredError) throw e;
    return null;
  }
}

type ApiRating = components["schemas"]["OrderRating"];

function ratingViewOf(data: ApiRating): OrderRatingView {
  return {
    state: data.state,
    openUntilUtc: data.open_until,
    ratedBy: data.rated_by,
    driverFirstName: data.driver_first_name,
    rating: data.rating
      ? {
          stars: data.rating.stars,
          tags: data.rating.tags,
          comment: data.rating.comment,
          ratedAtUtc: data.rating.rated_at,
        }
      : null,
  };
}

/** ESP-07: like the proofs; null when it could not be read, and the card is then not shown. */
async function readRating(client: Client, id: string): Promise<OrderRatingView | null> {
  try {
    const { data, error, response } = await client.GET("/v1/orders/{id}/rating", {
      params: { path: { id } },
    });
    if (response.status === 401) fail(response.status, error);
    return response.ok && data ? ratingViewOf(data) : null;
  } catch (e) {
    if (e instanceof AuthRequiredError) throw e;
    return null;
  }
}

/** CMD-06: the PDF of the order, made by the API on each call (same session cookie, same scope as the order). */
const slipOf = (id: string) => (locale: Locale) => `/v1/orders/${id}/slip?lang=${locale}`;

/** R208: the new price, as the screens read it. */
function weightPriceOf(order: ApiOrder): OrderDetail["weightPrice"] {
  const price = order.weight_price;
  if (!price) return null;
  return {
    status: price.status,
    previousTotalMillimes: price.previous_total_millimes,
    totalMillimes: price.total_millimes,
    askedAt: price.asked_at,
    answeredAt: price.answered_at,
  };
}

/** The API order carries no failure reason: it stays empty (RV-28). `proofs` null: the read failed. */
function detailOf(
  order: ApiOrder,
  history: ApiTracking,
  proofs: ApiProof[] | null,
  rating: OrderRatingView | null,
  cashReceipts: CashReceipt[] | null,
): OrderDetail {
  const proofByParcel = new Map((proofs ?? []).map((p) => [p.parcel_id, proofOf(p)]));
  const timeline: TimelineEntry[] = history.history.map((e) => ({
    kind: "order",
    status: e.status,
    atUtc: e.at,
  }));
  return {
    code: order.tracking_number,
    createdAt: order.created_at,
    service: order.service,
    status: order.status,
    etaUtc: order.eta_at,
    etaFromUtc: order.eta_from ?? null,
    lossReported: order.loss_reported,
    proofsFailed: proofs === null,
    sender: { name: order.sender.name ?? CLOSED_ACCOUNT_NAME, address: order.sender.address },
    recipient: {
      name: order.recipient.name ?? CLOSED_ACCOUNT_NAME,
      address: order.recipient.address,
    },
    totalMillimes: order.total_millimes,
    ...(order.promo_code ? { promoCode: order.promo_code } : {}),
    priceLines: order.lines.map((line) => ({
      kind: line.kind,
      unitMillimes: line.unit_millimes,
      count: line.count,
      millimes: line.millimes,
    })),
    ...(order.surcharges?.length
      ? { surcharges: order.surcharges.map(({ code, millimes }) => ({ code, millimes })) }
      : {}),
    codTotalMillimes: order.cod_total_millimes,
    paymentMode: order.payment_mode,
    cancel: recordOf(order),
    cancelOffer: offerOf(order.cancel_option),
    weightPrice: weightPriceOf(order),
    parcels: order.parcels.map((p) => ({
      index: p.index,
      barcode: p.barcode,
      size: p.type,
      fragile: order.fragile,
      status: p.status,
      attempts: p.attempts,
      weightDeclaredG: p.weight_declared_g,
      weightMeasuredG: p.weight_measured_g,
      codMillimes: p.cod_millimes,
      weightToleranceG: p.weight_tolerance_g,
      weightOverTolerance: exceedsWeightTolerance(
        p.weight_declared_g,
        p.weight_measured_g,
        p.weight_tolerance_g,
      ),
      failureReason: null,
      proof: proofByParcel.get(p.id) ?? null,
    })),
    timeline,
    rating,
    cashReceipts,
    slipHref: slipOf(order.id),
  };
}

type ApiCopy = components["schemas"]["OrderCopy"];

const copyAddress = ({ zone_id, ...address }: ApiCopy["sender"]["address"]) => ({
  ...address,
  zoneId: zone_id,
});

/** CMD-11: the API's copy as the order form's view. */
export const copyOf = ({ sender, recipient, parcel, service }: ApiCopy): OrderCopyView => ({
  sender: { name: sender.name, phone: sender.phone, address: copyAddress(sender.address) },
  recipient: {
    name: recipient.name,
    phone: recipient.phone,
    address: copyAddress(recipient.address),
    instructions: recipient.instructions,
    smsLanguage: recipient.sms_locale,
  },
  parcel: {
    type: parcel.type,
    weightsG: parcel.parcels.map((p) => p.weight_g),
    content: parcel.content,
    declaredValueMillimes: parcel.declared_value_millimes,
    fragile: parcel.fragile,
    packaging: parcel.packaging,
    codMillimes: parcel.cod_millimes,
  },
  service,
});

type OrdersRead = Pick<
  OrdersPort,
  | "listOrders"
  | "listNews"
  | "getConfirmation"
  | "getOrderDetail"
  | "getOrderCopy"
  | "getOrderDriver"
  | "callDriver"
  | "getOrderChat"
  | "sendOrderChatMessage"
  | "readOrderChat"
  | "getRecipientLinkDriver"
  | "cancelOrder"
  | "answerWeightPrice"
  | "rateOrder"
  | "listPricesToAnswer"
  | "lookupTracking"
  | "lookupRecipientLink"
  | "updateRecipientLink"
>;

type ApiRecipientLink = components["schemas"]["RecipientLink"];

/** The API's snake_case answer as the page's view. The four SUI-03 fields are optional in the contract: absent reads as null. */
function recipientLinkOf(data: ApiRecipientLink): RecipientLinkView {
  return {
    trackingNumber: data.tracking_number,
    status: data.status,
    etaUtc: data.eta_at,
    etaFromUtc: data.eta_from ?? null,
    history: data.history.map((e) => ({ status: e.status, atUtc: e.at })),
    locale: data.locale,
    senderName: data.sender_name,
    amountDueMillimes: data.amount_due_millimes,
    address: data.address,
    landmark: data.landmark,
    instructions: data.instructions,
    parcels: data.parcels.map((p) => ({
      position: p.position,
      status: p.status,
      deliveryCode: p.delivery_code,
    })),
    lastFailure: data.last_failure
      ? {
          reason: data.last_failure.reason_code,
          atUtc: data.last_failure.at,
          lastTry: data.last_failure.last_try ?? false,
        }
      : null,
    slotOffer: data.slot_offer
      ? {
          answerByUtc: data.slot_offer.answer_by,
          windows: data.slot_offer.windows.map((w) => ({ startUtc: w.start_at, endUtc: w.end_at })),
        }
      : null,
    chosenSlot: data.chosen_slot
      ? {
          startUtc: data.chosen_slot.start_at,
          endUtc: data.chosen_slot.end_at,
          chosenAtUtc: data.chosen_slot.chosen_at,
        }
      : null,
    positionSharedAtUtc: data.position_shared_at ?? null,
    rating: data.rating ?? null,
    cashReceipts: (data.cash_receipts ?? []).map(cashReceiptOf),
  };
}

/** The shape of a recipient link token; the API answers 400 to another and counts it as a miss. */
const LINK_TOKEN = /^[A-Za-z0-9_-]{22}$/;

/**
 * SUI-06, ESP-07: what a refused driver or chat read means. A 429 or a 5xx is a failed read (it says
 * nothing about the delivery); a 404 is null (no such order, or a dead link); any other refusal reads
 * as `none` (no driver, no chat).
 */
function refusedRead<T>(status: number, error: unknown, none: T): T | null {
  if (status === 429 || status >= 500) throw new ServerError(traceIdOf(error));
  if (status === 404) return null;
  return none;
}

function chatOf(orderId: string, data: components["schemas"]["OrderChat"]): OrderChatView {
  return {
    orderId,
    state: data.state,
    driverFirstName: data.driver_first_name,
    unread: data.unread,
    messages: data.messages.map((m) => ({
      id: m.id,
      from: m.from,
      text: m.text,
      sentAtUtc: m.sent_at,
      earlier: m.earlier,
    })),
  };
}

function driverOf(data: components["schemas"]["DeliveryDriver"]): DeliveryDriverView {
  if (data.state !== "onTheWay") return NO_DRIVER;
  const { position } = data;
  return {
    state: "onTheWay",
    firstName: data.first_name,
    position: position ? { lat: position.lat, lng: position.lng, atUtc: position.at } : null,
    destination: data.destination,
    canCall: data.can_call,
  };
}

const CALL_REASONS = [
  "callClosed",
  "callLimit",
  "noPhone",
  "callNotStarted",
  "callUnknown",
] as const;
const isCallRefusal = (reason: string | undefined): reason is (typeof CALL_REASONS)[number] =>
  (CALL_REASONS as readonly (string | undefined)[]).includes(reason);

export function createApiOrdersRead(client: Client): OrdersRead {
  // SUI-06, ESP-07: the id behind a tracking number never changes, so the repeated driver and chat
  // reads ask it once.
  const orderIds = new Map<string, string>();
  /** The order's id, or the refusal to read: an unknown or malformed number is a 404. */
  async function lookupId(
    code: string,
  ): Promise<{ id: string } | { id: null; status: number; error: unknown }> {
    const known = orderIds.get(code);
    if (known) return { id: known };
    const unknown = { id: null, status: 404, error: null };
    if (!isValidTrackingCode(code)) return unknown;
    const tracking = normalizeTrackingCode(code);
    const { data, error, response } = await client.GET("/v1/orders", {
      params: { query: { tracking, limit: 1 } },
    });
    if (!response.ok || !data) return { id: null, status: response.status, error };
    const id = data.items.find((o) => o.tracking_number === tracking)?.id;
    if (!id) return unknown;
    orderIds.set(code, id);
    return { id };
  }
  // The list read lives as long as the screen: chips, search and pages filter it locally. It is the
  // full list, or one period's for a bounded list.
  let cached: { key: string; list: Promise<ApiOrder[]> } | null = null;
  return {
    async listOrders(session, query, options) {
      // R503: a failed delivery waits whatever its order's age, so this read has no period.
      const failedOnly = query.filter === "deliveryFailed";
      const filter = failedOnly ? ({ parcel_status: "delivery_failed" } as const) : undefined;
      const period = options?.bounded && !failedOnly ? periodOf(query.month, new Date()) : null;
      const range = period ? { from: period.from, to: period.to } : undefined;
      const span = failedOnly ? "failed" : range ? `${range.from}|${range.to}` : "all";
      const key = `${session.userId}|${span}`;
      if (!cached || cached.key !== key || options?.fresh) {
        const entry = { key, list: listAll(client, undefined, range, filter) };
        cached = entry;
        // A failed read is not kept: the next call asks again.
        entry.list.catch(() => {
          if (cached === entry) cached = null;
        });
      }
      const row = (order: ApiOrder): OrderRow =>
        options?.forApp
          ? { ...rowOf(order), etaUtc: order.eta_at, etaFromUtc: order.eta_from ?? null }
          : rowOf(order);
      const rows = (await cached.list).map(row);
      const view = {
        pageSize: options?.pageSize,
        forApp: options?.forApp,
      };
      if (!period) return buildOrdersPage(rows, query, view);
      const inPeriod = rows.filter((row) => period.includes(row.createdAt));
      // A full number outside the period is asked by itself.
      const code = trackingSearched(query.q);
      const other =
        code && !inPeriod.some((row) => row.code === code)
          ? await findByTracking(client, code)
          : undefined;
      return buildOrdersPage(inPeriod, query, { ...view, found: other && row(other) });
    },

    async listNews() {
      const { data, error, response } = await client.GET("/v1/orders", {
        params: { query: { limit: NEWS_ORDERS } },
      });
      if (!response.ok || !data) fail(response.status, error);
      const reads = await Promise.allSettled(
        data.items.slice(0, NEWS_ORDERS).map(async (order) => ({
          code: order.tracking_number,
          history: (await readHistory(client, order.tracking_number)).history.map((e) => ({
            status: e.status,
            atUtc: e.at,
          })),
        })),
      );
      const failed = reads.filter((r) => r.status === "rejected");
      const signedOut = failed.find((r) => r.reason instanceof AuthRequiredError);
      // one order's history may fail; all of them is an error to retry
      if (signedOut || (failed.length > 0 && failed.length === reads.length))
        throw (signedOut ?? failed[0]!).reason;
      return newsOf(
        reads.flatMap((r) => (r.status === "fulfilled" ? [r.value] : [])),
        Date.now(),
      );
    },

    async getConfirmation(_session, code) {
      const id = await idOf(client, code);
      if (!id) return null;
      const order = await readOrder(client, id);
      if (!order) return null;
      return {
        code: order.tracking_number,
        // Required by the contract; an answer without it hides the line rather than failing.
        pickup: order.pickup_slot
          ? { startUtc: order.pickup_slot.start_at, endUtc: order.pickup_slot.end_at }
          : null,
        slipHref: slipOf(order.id),
        status: order.status,
        cancelOffer: offerOf(order.cancel_option),
        cancel: recordOf(order),
      };
    },

    async getOrderDetail(_session, code): Promise<OrderDetailResult> {
      const id = await idOf(client, code);
      if (!id) return { status: "notFound" };
      const order = await readOrder(client, id);
      if (!order) return { status: "notFound" };
      // Not in the order: the events come from the public tracking, which has no personal data.
      // SUI-05: the proofs are asked only once a parcel is handed over, along with the events.
      const delivered = order.parcels.some((p) => p.status === "handed_over");
      // ESP-07: the rating is asked only once the order has ended with a parcel handed over.
      const rated = order.status === "delivered" || order.status === "partially_delivered";
      const [history, proofs, rating, cashReceipts] = await Promise.all([
        readHistory(client, order.tracking_number),
        delivered ? readProofs(client, id) : [],
        rated ? readRating(client, id) : null,
        readCashReceipts(client, id),
      ]);
      return { status: "found", order: detailOf(order, history, proofs, rating, cashReceipts) };
    },

    async getOrderCopy(_session, code) {
      const id = await idOf(client, code);
      if (!id) return { status: "notFound" };
      const { data, error, response } = await client.GET("/v1/orders/{id}/copy", {
        params: { path: { id } },
      });
      if (response.status === 404) return { status: "notFound" };
      if (!response.ok || !data) fail(response.status, error);
      return { status: "found", copy: copyOf(data) };
    },

    async getOrderDriver(_session, code) {
      const order = await lookupId(code);
      if (order.id === null) return refusedRead(order.status, order.error, NO_DRIVER);
      const { data, error, response } = await client.GET("/v1/orders/{id}/driver", {
        params: { path: { id: order.id } },
      });
      if (!response.ok || !data) return refusedRead(response.status, error, NO_DRIVER);
      return driverOf(data);
    },

    async callDriver(_session, code, key): Promise<CallResult> {
      try {
        const order = await lookupId(code);
        if (order.id === null) return order.status === 429 ? "tooMany" : "failed";
        const { data, error, response } = await client.POST("/v1/orders/{id}/calls", {
          params: { path: { id: order.id }, header: { "Idempotency-Key": key } },
        });
        if (data) return "ringing";
        const fields = asErrorBody(error)?.error.fields ?? [];
        const reason = fields.find((f) => f.name === "call")?.reason;
        if ((response.status === 409 || response.status === 503) && isCallRefusal(reason))
          return reason;
        return response.status === 429 ? "tooMany" : "failed";
      } catch (error) {
        if (error instanceof NetworkError) return "failed";
        throw error;
      }
    },

    async getOrderChat(_session, code) {
      const order = await lookupId(code);
      if (order.id === null) return refusedRead(order.status, order.error, NO_CHAT);
      const { data, error, response } = await client.GET("/v1/orders/{id}/chat", {
        params: { path: { id: order.id } },
      });
      if (!response.ok || !data) return refusedRead(response.status, error, NO_CHAT);
      return chatOf(order.id, data);
    },

    async sendOrderChatMessage(_session, code, text, key): Promise<SendChatResult> {
      const refusal = (status: number) => (status === 429 ? "tooMany" : "failed");
      try {
        const order = await lookupId(code);
        if (order.id === null) return refusal(order.status);
        const { data, error, response } = await client.POST("/v1/orders/{id}/chat/messages", {
          params: { path: { id: order.id }, header: { "Idempotency-Key": key } },
          body: { text },
        });
        if (data) return { sentId: data.id };
        // A 409 on `chat` is a refusal; another one (the key, a busy row) is a failed send.
        const reason = asErrorBody(error)?.error.fields.find((f) => f.name === "chat")?.reason;
        if (response.status === 409 && (reason === "chatClosed" || reason === "chatFull"))
          return reason;
        return refusal(response.status);
      } catch (error) {
        if (error instanceof NetworkError) return "failed";
        throw error;
      }
    },

    async readOrderChat(_session, code, upTo) {
      const order = await lookupId(code);
      if (order.id === null) return;
      const { error, response } = await client.PUT("/v1/orders/{id}/chat/read", {
        params: { path: { id: order.id } },
        body: { up_to: upTo },
      });
      if (!response.ok) fail(response.status, error);
    },

    async getRecipientLinkDriver(token) {
      if (!LINK_TOKEN.test(token)) return null;
      const { data, error, response } = await client.GET("/v1/recipient-links/{token}/driver", {
        params: { path: { token } },
      });
      if (!response.ok || !data) return refusedRead(response.status, error, NO_DRIVER);
      return driverOf(data);
    },

    async cancelOrder(_session, code, acceptance): Promise<CancelResult> {
      const id = await idOf(client, code);
      if (!id) return { status: "notFound" };
      cached = null; // the list changes with a cancel
      // Replay by state (x-replay: state): no Idempotency-Key, the server answers 200 again.
      // RV-05 (#152): a fee that applies goes with the amount the dialog named, and only then.
      const body =
        acceptance.acceptedFee === "applies"
          ? {
              accepted_fee: "applies" as const,
              accepted_fee_millimes: acceptance.acceptedFeeMillimes,
            }
          : { accepted_fee: acceptance.acceptedFee };
      const { data, error, response } = await client.POST("/v1/orders/{id}/cancel", {
        params: { path: { id } },
        body,
      });
      if (response.ok && data) return { status: "canceled", fee: data.fee };
      if (response.status === 404) return { status: "notFound" };
      const fields = asErrorBody(error)?.error.fields ?? [];
      if (response.status === 409) {
        const claimOnly = fields.some((f) => f.name === "status" && f.reason === "claimOnly");
        return { status: claimOnly ? "claimOnly" : "notCancellable" };
      }
      if (
        response.status === 422 &&
        fields.some((f) => FEE_FIELDS.has(f.name) && f.reason === "feeRequired")
      ) {
        // The API wants the exact fee and amount (the 422 does not carry the new amount). Read the
        // order once and say what to accept now (B2).
        const current = await readOrder(client, id);
        if (!current) return { status: "notFound" };
        const offer = offerOf(current.cancel_option);
        if (offer.option === "claimOnly") return { status: "claimOnly" };
        if (offer.option === "none") return { status: "notCancellable" };
        // The server refused the fee and amount it still asks for: a fault, not something to ask again.
        if (sameAcceptance(acceptanceOf(offer), acceptance))
          throw new ServerError(traceIdOf(error));
        return { status: "feeRequired", offer };
      }
      return fail(response.status, error);
    },

    async answerWeightPrice(_session, code, decision, totalMillimes) {
      const id = await idOf(client, code);
      if (!id) return { status: "notFound" };
      cached = null; // the list shows the total and the badge
      const { data, error, response } = await client.POST("/v1/orders/{id}/weight-price", {
        params: { path: { id } },
        body: { decision, total_millimes: totalMillimes },
      });
      if (response.ok && data) return { status: "answered" };
      if (response.status === 404) return { status: "notFound" };
      const reasons = asErrorBody(error)?.error.fields.map((f) => f.reason) ?? [];
      if (
        (response.status === 422 && reasons.includes("quoteChanged")) ||
        (response.status === 409 && reasons.includes("notWaiting"))
      )
        return { status: "changed" };
      if (response.status === 409 && reasons.includes("deliveryRunning"))
        return { status: "running" };
      return fail(response.status, error);
    },

    async rateOrder(_session, code, input) {
      const id = await idOf(client, code);
      if (!id) return { status: "notFound" };
      const { data, error, response } = await client.PUT("/v1/orders/{id}/rating", {
        params: { path: { id } },
        body: input,
      });
      if (response.ok && data) return { status: "rated", rating: ratingViewOf(data) };
      if (response.status === 404) return { status: "notFound" };
      const reason = refusalReason(error);
      if (
        response.status === 409 &&
        (reason === "alreadyRated" || reason === "notDelivered" || reason === "ratingClosed")
      )
        return { status: "refused", reason };
      return fail(response.status, error);
    },

    async listPricesToAnswer() {
      const orders = await listAll(client, undefined, undefined, { weight_price: "pending" });
      // The row must carry what was asked for (RV-32): a lost filter would name other orders.
      return orders
        .filter((order) => order.weight_price?.status === "pending")
        .map((order) => order.tracking_number);
    },

    async lookupTracking(code): Promise<TrackingResult> {
      if (!isValidTrackingCode(code)) return { status: "invalid-format" };
      try {
        const { data, response } = await client.GET("/v1/tracking/{number}", {
          params: { path: { number: normalizeTrackingCode(code) } },
        });
        if (response.status === 404) return { status: "not-found" };
        if (response.status === 400) return { status: "invalid-format" };
        if (!response.ok || !data) return { status: "unavailable" };
        return {
          status: "found",
          tracking: {
            status: data.status,
            etaUtc: data.eta_at,
            etaFromUtc: data.eta_from ?? null,
            history: data.history.map((e) => ({ status: e.status, atUtc: e.at })),
            fromCity: data.from_city,
            toCity: data.to_city,
            parcelCount: data.parcel_count,
            parcelOutcomes: data.parcel_outcomes,
          },
        };
      } catch {
        return { status: "unavailable" };
      }
    },

    async lookupRecipientLink(token): Promise<RecipientLinkResult> {
      // A token of another shape is a dead link; the API would answer 400 and count it as a miss.
      if (!LINK_TOKEN.test(token)) return { status: "not-found" };
      try {
        const { data, response } = await client.GET("/v1/recipient-links/{token}", {
          params: { path: { token } },
        });
        if (response.status === 404 || response.status === 400) return { status: "not-found" };
        if (!response.ok || !data) return { status: "unavailable" };
        return { status: "found", link: recipientLinkOf(data) };
      } catch {
        return { status: "unavailable" };
      }
    },

    async updateRecipientLink(token, update: RecipientLinkUpdate): Promise<RecipientUpdateResult> {
      if (!LINK_TOKEN.test(token)) return { status: "not-found" };
      try {
        const { data, error, response } = await client.PATCH("/v1/recipient-links/{token}", {
          params: { path: { token } },
          body: {
            ...(update.locale !== undefined ? { locale: update.locale } : {}),
            ...(update.landmark !== undefined ? { landmark: update.landmark } : {}),
            ...(update.position
              ? {
                  position: {
                    lat: update.position.lat,
                    lng: update.position.lng,
                    accuracy_m: update.position.accuracyM,
                  },
                }
              : {}),
            ...(update.slot
              ? { slot: { start_at: update.slot.startUtc, end_at: update.slot.endUtc } }
              : {}),
            ...(update.rating !== undefined ? { rating: update.rating } : {}),
          },
        });
        if (response.status === 404) return { status: "not-found" };
        if (response.status === 400) return { status: "refused", reason: "invalid" };
        if (response.status === 409) {
          const reason = refusalReason(error);
          return {
            status: "refused",
            reason: reason === "alreadyRated" || reason === "notDelivered" ? reason : "orderEnded",
          };
        }
        if (response.status === 422) {
          const reason = refusalReason(error);
          return {
            status: "refused",
            reason: reason === "slotNotOffered" ? reason : "slotInvalid",
          };
        }
        if (!response.ok || !data) return { status: "unavailable" };
        return { status: "found", link: recipientLinkOf(data) };
      } catch {
        return { status: "unavailable" };
      }
    },
  };
}

/** The `reason` of a refused field (contract: `slotNotOffered`, `slotInvalid`, `alreadyRated`...). */
function refusalReason(error: unknown): string | null {
  return asErrorBody(error)?.error.fields[0]?.reason ?? null;
}
